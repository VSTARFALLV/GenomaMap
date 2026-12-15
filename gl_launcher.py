"""GenomaMap launcher — GPU-рендер интерфейса (pyglet + Pillow).

Окно 1200x670 без рамки, поверх игры. Все статические слои (фон, карточки,
иконки, подписи) рисуются Pillow в текстуры 1:1 к пикселям окна — поэтому
текст и скругления остаются резкими. Интерактивный слой (переключатели,
ползунки, подсветка наведения, анимации) — спрайты pyglet.

Состояние читается из state JSON (пишет Tk-приложение), команды уходят
по TCP (ipc_port) с фолбэком в cmd-файл. Протокол не менялся.
"""
from __future__ import annotations

import ctypes
import gc
import json
import math
import os
import queue
import sys
import threading
import time

import pyglet
from pyglet.window import mouse as mouse_mod
from PIL import Image, ImageDraw, ImageFilter, ImageFont

pyglet.options["shadow_window"] = False

# --------------------------------------------------------------- геометрия
W, H = 1200, 670
SIDEBAR_W = 232
CONTENT_X = 258
CONTENT_R = 1174
HEADER_H = 88

CARD_LEFT_W = 574          # карта
CARD_W = 566               # статы / hud / бинды
RIGHT_X = 846
RIGHT_W = 328
PREVIEW_X = 854
PREVIEW_W = 320

# ------------------------------------------------------------------ цвета
BG_TOP = (19, 13, 34)
BG_BOTTOM = (6, 4, 11)

PANEL_TOP = (28, 20, 46)
PANEL_BOTTOM = (17, 13, 30)
PANEL_STROKE = (94, 66, 142, 120)
TILE_TOP = (34, 25, 54)
TILE_BOTTOM = (23, 17, 38)
TILE_STROKE = (75, 54, 110, 120)

TEXT = (240, 236, 250)
TEXT_SOFT = (188, 176, 210)
DIM = (136, 124, 160)
FAINT = (96, 86, 116)

ACCENT = (168, 85, 247)
ACCENT_HI = (208, 130, 255)
ACCENT_LO = (124, 58, 237)
PINK = (238, 110, 222)
CYAN = (64, 216, 240)
GREEN = (74, 222, 128)
AMBER = (250, 186, 84)
RED = (250, 112, 128)
WHITE = (255, 255, 255)

STATS = (
    ("health", "Здоровье", "HP", (255, 108, 132)),
    ("stamina", "Стамина", "ST", (96, 234, 152)),
    ("thirst", "Вода", "W", (86, 214, 240)),
    ("hunger", "Еда", "F", (250, 190, 92)),
)

NAV = (("map", "Карта"), ("stats", "Статы"),
       ("hud", "HUD"), ("binds", "Бинды"))

TITLES = {
    "map": ("МИНИКАРТА", "ПАНЕЛЬ УПРАВЛЕНИЯ · THE ISLE"),
    "stats": ("СТАТЫ", "ОТОБРАЖЕНИЕ СТАТОВ НА КАРТЕ"),
    "hud": ("HUD", "ВЫНОСНАЯ ПАНЕЛЬ СТАТОВ"),
    "binds": ("БИНДЫ", "ГОРЯЧИЕ КЛАВИШИ"),
}

FONT_FILES = {
    "regular": (r"C:\Windows\Fonts\segoeui.ttf",),
    "semibold": (r"C:\Windows\Fonts\seguisb.ttf", r"C:\Windows\Fonts\segoeuib.ttf"),
    "bold": (r"C:\Windows\Fonts\segoeuib.ttf", r"C:\Windows\Fonts\seguisb.ttf"),
    "light": (r"C:\Windows\Fonts\segoeuil.ttf", r"C:\Windows\Fonts\segoeui.ttf"),
}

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

_VK_LABELS = {
    0x20: "Space", 0x09: "Tab", 0x0D: "Enter", 0x1B: "Esc",
    0x26: "↑", 0x28: "↓", 0x25: "←", 0x27: "→",
    0x24: "Home", 0x23: "End", 0x2D: "Ins", 0x2E: "Del",
    0x21: "PgUp", 0x22: "PgDn",
}

_FONT_CACHE: dict = {}
_TXT_CACHE: dict = {}
_TEX_CACHE: dict = {}
_IMG_CACHE: dict = {}
_TEXT_LOCK = threading.Lock()


# ------------------------------------------------------------------ утилиты
def _rgba(color, alpha: int = 255):
    if len(color) >= 4:
        return (int(color[0]), int(color[1]), int(color[2]), int(color[3]))
    return (int(color[0]), int(color[1]), int(color[2]), int(alpha))


def _mix(a, b, t: float):
    t = max(0.0, min(1.0, t))
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def _light(color, t: float):
    return _mix(color, (255, 255, 255), t)


def _dark(color, t: float):
    return _mix(color, (0, 0, 0), t)


def _vgrad(w, h, c0, c1):
    w = max(1, int(round(w)))
    h = max(1, int(round(h)))
    a, b = _rgba(c0), _rgba(c1)
    strip = Image.new("RGBA", (1, h))
    px = strip.load()
    for y in range(h):
        t = y / max(1, h - 1)
        px[0, y] = (int(a[0] + (b[0] - a[0]) * t),
                    int(a[1] + (b[1] - a[1]) * t),
                    int(a[2] + (b[2] - a[2]) * t),
                    int(a[3] + (b[3] - a[3]) * t))
    return strip.resize((w, h), Image.BILINEAR)


def _hgrad(w, h, c0, c1):
    w = max(1, int(round(w)))
    h = max(1, int(round(h)))
    a, b = _rgba(c0), _rgba(c1)
    strip = Image.new("RGBA", (w, 1))
    px = strip.load()
    for x in range(w):
        t = x / max(1, w - 1)
        px[x, 0] = (int(a[0] + (b[0] - a[0]) * t),
                    int(a[1] + (b[1] - a[1]) * t),
                    int(a[2] + (b[2] - a[2]) * t),
                    int(a[3] + (b[3] - a[3]) * t))
    return strip.resize((w, h), Image.BILINEAR)


def _rounded(w, h, r, fill=None, top=None, bottom=None,
             outline=None, ow=1.0):
    """Скруглённый прямоугольник с суперсэмплингом (резкие края)."""
    w = max(1, int(round(w)))
    h = max(1, int(round(h)))
    r = max(0, min(int(round(r)), w // 2, h // 2))
    ss = 4 if max(w, h) <= 120 else 3
    W2, H2 = w * ss, h * ss
    fill_alpha = 255
    if top is not None and bottom is not None:
        base = _vgrad(w, h, top, bottom)
        if base.size != (W2, H2):
            base = base.resize((W2, H2), Image.BILINEAR)
    elif fill is not None:
        fill_alpha = _rgba(fill)[3]
        base = Image.new("RGBA", (w, h), _rgba(fill))
        if base.size != (W2, H2):
            base = base.resize((W2, H2), Image.BILINEAR)
    else:
        base = Image.new("RGBA", (W2, H2), (0, 0, 0, 0))
    if fill is not None or (top is not None and bottom is not None):
        mask = Image.new("L", (W2, H2), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            [0, 0, W2 - 1, H2 - 1], radius=r * ss, fill=255)
        if fill_alpha < 255:
            mask = mask.point(lambda v: v * fill_alpha // 255)
        base.putalpha(mask)
    if outline is not None:
        ImageDraw.Draw(base).rounded_rectangle(
            [0, 0, W2 - 1, H2 - 1], radius=r * ss,
            outline=_rgba(outline), width=max(1, int(round(ow * ss))))
    return base.resize((w, h), Image.LANCZOS)


def _glow(w, h, r, color, blur=18, alpha=80, pad=20):
    key = ("glow", int(w), int(h), int(r), _rgba(color), int(blur),
           int(alpha), int(pad))
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached

    def build():
        ww, hh = max(1, int(w)), max(1, int(h))
        canvas = Image.new("RGBA", (ww + pad * 2, hh + pad * 2),
                           (0, 0, 0, 0))
        ImageDraw.Draw(canvas).rounded_rectangle(
            [pad, pad, pad + ww - 1, pad + hh - 1], radius=r,
            fill=_rgba(color, alpha))
        return canvas.filter(ImageFilter.GaussianBlur(blur))

    return _cache_img(key, build)


def _cache_img(key, builder):
    img = _IMG_CACHE.get(key)
    if img is None:
        if len(_IMG_CACHE) > 4096:
            _IMG_CACHE.clear()
            _TEX_CACHE.clear()
        img = builder()
        _IMG_CACHE[key] = img
    return img


def _texture(image):
    return pyglet.image.ImageData(
        image.width, image.height, "RGBA", image.tobytes(),
        pitch=-image.width * 4)


def _tex_cached(key, builder):
    tex = _TEX_CACHE.get(key)
    if tex is None:
        tex = _texture(_cache_img(key, builder))
        _TEX_CACHE[key] = tex
    return tex


def _sprite(key, builder):
    return pyglet.sprite.Sprite(_tex_cached(key, builder))


def _font(size, weight="regular"):
    size = int(max(6, round(size)))
    key = (size, weight)
    font = _FONT_CACHE.get(key)
    if font is not None:
        return font
    font = None
    for path in FONT_FILES.get(weight, FONT_FILES["regular"]):
        try:
            font = ImageFont.truetype(path, size)
            break
        except Exception:
            continue
    if font is None:
        try:
            font = ImageFont.load_default()
        except Exception:
            font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def _text_image(text, size, color, weight="regular", tracking=0.0):
    """PIL-картинка строки: обрезка по чернилам по X, единая базовая линия."""
    text = str(text)
    col = _rgba(color)
    key = (text, int(size), col, weight, round(float(tracking), 2))
    cached = _TXT_CACHE.get(key)
    if cached is not None:
        return cached
    # FreeType нельзя дергать из двух потоков: сборка текста — под локом
    with _TEXT_LOCK:
        cached = _TXT_CACHE.get(key)
        if cached is not None:
            return cached
        return _build_text_image(key, text, size, col, weight, tracking)


def _build_text_image(key, text, size, col, weight, tracking):
    font = _font(size, weight)
    try:
        ascent, descent = font.getmetrics()
    except Exception:
        ascent, descent = int(size), max(2, int(size * 0.25))
    try:
        if tracking:
            widths = [font.getlength(ch) for ch in text]
            tw = sum(widths) + tracking * max(0, len(text) - 1)
        else:
            widths = None
            tw = font.getlength(text)
    except Exception:
        widths = None
        tw = len(text) * size * 0.62
    cw = max(1, int(math.ceil(tw)) + 8)
    chh = ascent + descent + 6
    image = Image.new("RGBA", (cw, chh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    if widths:
        x = 3.0
        for char, cw_one in zip(text, widths):
            draw.text((x, 3), char, font=font, fill=col)
            x += cw_one + tracking
    else:
        draw.text((3, 3), text, font=font, fill=col)
    bbox = image.getbbox()
    if bbox:
        left = max(0, bbox[0] - 1)
        right = min(image.width, bbox[2] + 1)
        if right > left:
            image = image.crop((left, 0, right, chh))
    if len(_TXT_CACHE) > 2400:
        _TXT_CACHE.clear()
    _TXT_CACHE[key] = image
    return image


def _text_sprite(text, size, color, weight="regular", tracking=0.0):
    key = (str(text), int(size), _rgba(color), weight,
           round(float(tracking), 2))
    builder = (lambda: _text_image(text, size, color, weight, tracking))
    tex = _TEX_CACHE.get(key)
    if tex is None:
        tex = _texture(_cache_img(key, builder))
        _TEX_CACHE[key] = tex
    return pyglet.sprite.Sprite(tex)


def _draw_text(canvas, text, x, top, size, color, weight="regular",
               tracking=0.0, align="left"):
    image = _text_image(text, size, color, weight, tracking)
    px = x
    if align == "center":
        px -= image.width / 2
    elif align == "right":
        px -= image.width
    canvas.alpha_composite(image, (int(round(px)), int(round(top))))
    return image.width


def _draw_text_center(canvas, text, cx, cy, size, color, weight="regular",
                      tracking=0.0):
    image = _text_image(text, size, color, weight, tracking)
    canvas.alpha_composite(
        image, (int(round(cx - image.width / 2)),
                int(round(cy - image.height / 2))))
    return image.width


# ------------------------------------------------------------------- иконки
def _icon_image(name, color, size=18):
    key = ("icon", name, _rgba(color), int(size))
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    s = int(size)
    ss = 4
    S = s * ss
    image = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    c = _rgba(color)
    lw = max(1, int(round(1.55 * ss)))

    def line(x0, y0, x1, y1, width=None):
        draw.line([(x0 * S, y0 * S), (x1 * S, y1 * S)],
                  fill=c, width=width or lw)

    def poly(points):
        draw.polygon([(p[0] * S, p[1] * S) for p in points], fill=c)

    def rect(x0, y0, x1, y1, radius=0.0, fill=True, width=None):
        draw.rounded_rectangle([x0 * S, y0 * S, x1 * S, y1 * S],
                               radius=radius * S,
                               outline=None if fill else c,
                               fill=c if fill else None,
                               width=None if fill else (width or lw))

    def circle(cx, cy, r, fill=False, width=None):
        draw.ellipse([(cx - r) * S, (cy - r) * S,
                      (cx + r) * S, (cy + r) * S],
                     outline=None if fill else c,
                     fill=c if fill else None,
                     width=None if fill else (width or lw))

    if name == "pin":
        circle(0.5, 0.40, 0.23)
        circle(0.5, 0.40, 0.075, fill=True)
        poly([(0.30, 0.56), (0.70, 0.56), (0.50, 0.92)])
    elif name == "bars":
        rect(0.14, 0.50, 0.30, 0.88, 0.04)
        rect(0.42, 0.22, 0.58, 0.88, 0.04)
        rect(0.70, 0.36, 0.86, 0.88, 0.04)
    elif name == "hud":
        rect(0.06, 0.18, 0.94, 0.82, 0.10, fill=False)
        rect(0.18, 0.56, 0.82, 0.70, 0.03)
        circle(0.26, 0.36, 0.055, fill=True)
        circle(0.42, 0.36, 0.055, fill=True)
    elif name == "keys":
        rect(0.04, 0.24, 0.96, 0.76, 0.12, fill=False)
        for kx in (0.24, 0.42, 0.60, 0.78):
            circle(kx, 0.40, 0.05, fill=True)
        line(0.28, 0.62, 0.72, 0.62)
    elif name == "steam":
        circle(0.42, 0.52, 0.30, width=lw)
        line(0.20, 0.66, 0.58, 0.44)
        circle(0.66, 0.32, 0.12, fill=True)
        circle(0.18, 0.68, 0.10, fill=True)
    elif name == "play":
        poly([(0.30, 0.16), (0.84, 0.50), (0.30, 0.84)])
    elif name == "stop":
        poly([(0.28, 0.28), (0.72, 0.28), (0.72, 0.72), (0.28, 0.72)])
    elif name == "edit":
        line(0.5, 0.14, 0.5, 0.86)
        line(0.14, 0.5, 0.86, 0.5)
        poly([(0.5, 0.04), (0.40, 0.20), (0.60, 0.20)])
        poly([(0.5, 0.96), (0.40, 0.80), (0.60, 0.80)])
        poly([(0.04, 0.5), (0.20, 0.40), (0.20, 0.60)])
        poly([(0.96, 0.5), (0.80, 0.40), (0.80, 0.60)])
    elif name == "cross":
        line(0.26, 0.26, 0.74, 0.74, lw)
        line(0.74, 0.26, 0.26, 0.74, lw)
    elif name == "bolt":
        poly([(0.58, 0.05), (0.22, 0.56), (0.46, 0.56),
              (0.38, 0.95), (0.78, 0.42), (0.53, 0.42)])
    elif name == "info":
        circle(0.5, 0.5, 0.39)
        circle(0.5, 0.31, 0.055, fill=True)
        line(0.5, 0.44, 0.5, 0.71)
    elif name == "exit":
        line(0.38, 0.18, 0.16, 0.18)
        line(0.16, 0.18, 0.16, 0.82)
        line(0.16, 0.82, 0.38, 0.82)
        line(0.44, 0.5, 0.86, 0.5)
        poly([(0.70, 0.34), (0.92, 0.50), (0.70, 0.66)])
    elif name == "check":
        line(0.18, 0.54, 0.42, 0.78, lw * 1.4)
        line(0.42, 0.78, 0.84, 0.26, lw * 1.4)
    elif name == "grid":
        for gx in (0.14, 0.55):
            for gy in (0.14, 0.55):
                rect(gx, gy, gx + 0.31, gy + 0.31, 0.03)
    elif name == "user":
        circle(0.5, 0.36, 0.20)
        draw.arc([0.14 * S, 0.50 * S, 0.86 * S, 1.06 * S],
                 start=180, end=360, fill=c, width=lw)
    elif name == "spark":
        line(0.5, 0.10, 0.5, 0.90)
        line(0.10, 0.5, 0.90, 0.5)
        line(0.22, 0.22, 0.78, 0.78)
        line(0.78, 0.22, 0.22, 0.78)
    else:
        circle(0.5, 0.5, 0.36)
    image = image.resize((s, s), Image.LANCZOS)
    if len(_IMG_CACHE) > 4096:
        _IMG_CACHE.clear()
        _TEX_CACHE.clear()
    _IMG_CACHE[key] = image
    return image


def _logo_image(size=36):
    key = ("logo", int(size))
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    s = int(size) * 3
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, s - 1, s - 1], radius=int(s * 0.30), fill=255)
    grad = _vgrad(s, s, (208, 132, 255), (124, 56, 236)).resize(
        (s, s), Image.BILINEAR)
    grad.putalpha(mask)
    image = Image.alpha_composite(image, grad)
    # блик сверху
    hl = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    ImageDraw.Draw(hl).rounded_rectangle(
        [int(s * 0.10), int(s * 0.06), int(s * 0.90), int(s * 0.34)],
        radius=int(s * 0.12), fill=(255, 255, 255, 26))
    image = Image.alpha_composite(image, hl)
    pin = _icon_image("pin", WHITE, max(8, int(size * 0.58)))
    image = image.resize((size, size), Image.LANCZOS)
    image.alpha_composite(pin, ((size - pin.width) // 2,
                                (size - pin.height) // 2))
    _IMG_CACHE[key] = image
    return image


def _knob_image(size=22):
    key = ("knob", int(size))
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    ss = 4
    s = size * ss
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.ellipse([0, 0, s - 1, s - 1], fill=(255, 255, 255, 40))
    pad = int(s * 0.10)
    draw.ellipse([pad, pad, s - 1 - pad, s - 1 - pad], fill=(255, 255, 255, 255))
    image = image.resize((size, size), Image.LANCZOS)
    _IMG_CACHE[key] = image
    return image


def _dot_image(color, size=8):
    key = ("dot", _rgba(color), int(size))
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    ss = 4
    s = size * ss
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    ImageDraw.Draw(image).ellipse([0, 0, s - 1, s - 1], fill=_rgba(color))
    image = image.resize((size, size), Image.LANCZOS)
    _IMG_CACHE[key] = image
    return image


# ------------------------------------------------------------------- фон
def _background():
    key = ("bg", W, H)
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    hw, hh = W // 2, H // 2
    image = _vgrad(hw, hh, BG_TOP, BG_BOTTOM)
    blobs = Image.new("RGBA", (hw, hh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(blobs)
    draw.ellipse([-130, -150, 300, 210], fill=(122, 62, 218, 110))
    draw.ellipse([hw - 170, -150, hw + 170, 200], fill=(206, 74, 198, 74))
    draw.ellipse([hw - 90, hh - 60, hw + 300, hh + 260],
                 fill=(38, 176, 216, 52))
    draw.ellipse([-120, hh - 120, 250, hh + 200], fill=(120, 50, 210, 70))
    blobs = blobs.filter(ImageFilter.GaussianBlur(62))
    image = Image.alpha_composite(image, blobs)
    # мягкое затемнение краёв
    vig = Image.new("L", (hw, hh), 0)
    ImageDraw.Draw(vig).ellipse(
        [-hw * 0.30, -hh * 0.45, hw * 1.30, hh * 1.45], fill=255)
    vig = vig.filter(ImageFilter.GaussianBlur(60))
    vig = vig.point(lambda v: max(0, int((255 - v) * 0.55)))
    dark_layer = Image.new("RGBA", (hw, hh), (0, 0, 0, 0))
    dark_layer.putalpha(vig)
    image = Image.alpha_composite(image, dark_layer)
    image = image.resize((W, H), Image.BILINEAR)
    # лёгкое зерно
    noise = Image.effect_noise((W, H), 16).convert("L")
    noise = noise.point(lambda v: max(0, (abs(v - 128) - 46) // 5))
    grain = Image.new("RGBA", (W, H), (255, 255, 255, 0))
    grain.putalpha(noise)
    image = Image.alpha_composite(image, grain)
    _IMG_CACHE[key] = image
    return image


def _soft_blob(size, color, alpha=34):
    key = ("blob", int(size), _rgba(color), alpha)
    cached = _IMG_CACHE.get(key)
    if cached is not None:
        return cached
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(image).ellipse(
        [0, 0, size - 1, size - 1], fill=_rgba(color, alpha))
    image = image.filter(ImageFilter.GaussianBlur(size / 5.0))
    _IMG_CACHE[key] = image
    return image


# ------------------------------------------------------------- state / IPC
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


def _bool(value) -> bool:
    return bool(value)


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
        return _VK_LABELS.get(code, f"VK{code}")
    return text


def _status_texts(state: dict):
    online = state.get("server_online")
    if online is True:
        server_long, server_short, server_color = (
            "Сервер: онлайн", "Онлайн", GREEN)
    elif online is False:
        server_long, server_short, server_color = (
            "Сервер: нет связи", "Нет связи", RED)
    else:
        server_long, server_short, server_color = (
            "Сервер: проверка…", "Проверка…", AMBER)
    map_status = str(state.get("map_status") or "Карта выключена")
    started = _bool(state.get("map_started"))
    map_color = ACCENT_HI if started else DIM
    game_active = _bool(state.get("game_active"))
    game_text = "Игра: активна" if game_active else "Игра: не активна"
    game_color = GREEN if game_active else DIM
    return {
        "server_long": server_long,
        "server_short": server_short,
        "server_color": server_color,
        "map_status": map_status,
        "map_color": map_color,
        "started": started,
        "game_text": game_text,
        "game_color": game_color,
        "game_active": game_active,
    }


# =====================================================================
class Launcher:
    # ------------------------------------------------------------------
    def __init__(self, state_path: str, cmd_path: str, preview_path: str) -> None:
        self.state_path = state_path
        self.cmd_path = cmd_path
        self.preview_path = preview_path
        self.state = _read_json(state_path)
        self.ipc = None
        self.ipc_port = None

        page = os.environ.get("GENOMAMAP_PAGE", "").strip().lower()
        self.page = page if page in ("map", "stats", "hud", "binds") else "map"

        self.mouse = (-100, -100)
        self.hovered = None
        self.pressed = None
        self.dragging = None            # активный ползунок
        self.drag_offset = None         # перетаскивание окна
        self.capturing = None
        self.command_at = 0.0
        self.last_preview = 0.0
        self.topmost_at = 0.0
        self.started = time.time()
        self.clock_t = 0.0

        self.fade = 1.0
        self.widgets = []
        self.overlays = {}
        self._prev_overlays = {}
        self.ctrl = []
        self.texts = []
        self.sliders = {}
        self.toggle_anims = []
        self.pulses = []
        self._alpha = {}
        self._toggle_prev = {}
        self._local = {}
        self._text_refs = {}

        self.preview_sprite = None
        self.preview_key = None
        self.preview_box = None
        self._preview_present = os.path.isfile(preview_path)

        self.window = pyglet.window.Window(
            W, H, caption="GenomaMap",
            style=pyglet.window.Window.WINDOW_STYLE_BORDERLESS)
        screen = self.window.display.get_screens()[0]
        self.window.set_location(
            max(0, (screen.width - W) // 2),
            max(0, (screen.height - H) // 2))
        self._topmost()
        try:
            self._hand_cursor = self.window.get_system_mouse_cursor(
                self.window.CURSOR_HAND)
        except Exception:
            self._hand_cursor = None

        self._bg = _background()
        self._ambient = self._make_ambient()
        self._base_tex_cache = {}
        self._warm_results = queue.Queue()
        self._warm_thread = None
        # фоновые страницы собираются, пока строится текущая
        self._start_warm_worker()
        self.base_sprite = None
        self.base_prev = None
        self.base_t = 1.0
        self._base_key_value = self._base_key()
        self._build_base()
        self._refresh()
        self._load_preview(force=True)
        self._refresh(keep_fade=True)
        self.fade = 0.35
        self._update_hover()
        self._drain_warm()
        try:
            gc.collect()
            gc.freeze()
            gc.disable()
        except Exception:
            pass
        self._gc_at = time.time() + 4.0

        pyglet.clock.schedule_interval(self._update, 1 / 60.0)
        self.window.push_handlers(self)

    # ---------------------------------------------------------- window/GPU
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

    def _make_ambient(self):
        specs = (
            (760, 64, 520, (176, 92, 255), 34),
            (300, 560, 620, (232, 96, 210), 26),
            (1080, 420, 460, (54, 196, 232), 22),
        )
        sprites = []
        for cx, cy, size, color, alpha in specs:
            blob = _soft_blob(size, color, alpha)
            sprite = pyglet.sprite.Sprite(_texture(blob))
            sprite.x = cx - size / 2
            sprite.y = H - cy - size / 2
            sprite.opacity = 120
            sprites.append((sprite, cx, cy, size))
        return sprites

    # -------------------------------------------------------------- IPC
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

    @staticmethod
    def _key_for(state: dict, preview_present: bool):
        state = state or {}
        return (
            str(state.get("version") or ""),
            _bool(preview_present),
        )

    def _base_key(self):
        return self._key_for(self.state, self._preview_present)

    def _sync_state(self) -> None:
        fresh = _read_json(self.state_path)
        if not fresh:
            return
        present = os.path.isfile(self.preview_path)
        if present != self._preview_present:
            self._preview_present = present
            self._ensure_base()
            self._refresh(keep_fade=True)
        if fresh == self.state:
            return
        self.state = fresh
        port = fresh.get("ipc_port")
        if port and port != self.ipc_port:
            self._connect_ipc(int(port))
        self._ensure_base()
        self._refresh(keep_fade=True)

    # -------------------------------------------------------- построение
    def _compose_base(self, page: str):
        """Pillow-слой страницы (дорого, вызывается только при промахе кеша)."""
        previous = self.page
        self.page = page
        self.preview_box = None
        try:
            canvas = self._bg.copy()
            draw = ImageDraw.Draw(canvas)
            self._draw_sidebar(canvas, draw)
            self._draw_header(canvas, draw)
            if page == "map":
                self._draw_map(canvas, draw)
            elif page == "stats":
                self._draw_stats(canvas, draw)
            elif page == "hud":
                self._draw_hud(canvas, draw)
            else:
                self._draw_binds(canvas, draw)
            return canvas
        finally:
            self.page = previous

    def _base_texture(self, page: str):
        key = (page, self._base_key())
        texture = self._base_tex_cache.get(key)
        if texture is None:
            if len(self._base_tex_cache) > 12:
                self._base_tex_cache.clear()
            canvas = self._compose_base(page)
            texture = _texture(canvas).get_texture()
            self._base_tex_cache[key] = texture
        return texture

    def _base_sprite_for(self, page: str):
        sprite = pyglet.sprite.Sprite(self._base_texture(page))
        sprite.x = 0
        sprite.y = 0
        return sprite

    def _invalidate_bases(self) -> None:
        self._base_tex_cache.clear()
        self._start_warm_worker()

    def _ensure_base(self) -> None:
        key = self._base_key()
        if key == self._base_key_value:
            return
        self._invalidate_bases()
        self._build_base()
        self._base_key_value = key

    def _start_warm_worker(self) -> None:
        """Запускает фоновую сборку PIL-слоёв остальных страниц."""
        try:
            if self._warm_thread is not None and self._warm_thread.is_alive():
                return
            snapshot = json.loads(json.dumps(self.state)) if self.state else {}
            preview = self._preview_present
            pages = [p for p in ("map", "stats", "hud", "binds")
                     if p != self.page]
            thread = threading.Thread(target=self._warm_worker,
                                      args=(pages, snapshot, preview),
                                      daemon=True)
            self._warm_thread = thread
            thread.start()
        except Exception:
            pass

    def _warm_worker(self, pages, snapshot, preview) -> None:
        for page in pages:
            try:
                clone = object.__new__(type(self))
                clone.state = snapshot
                clone.page = page
                clone._bg = self._bg
                clone._preview_present = preview
                clone.preview_box = None
                canvas = Launcher._compose_base(clone, page)
                self._warm_results.put((page, snapshot, preview, canvas))
            except Exception:
                continue

    def _drain_warm(self, prewarm: bool = True) -> None:
        """Поднимает готовые фоновые слои в текстуры (main thread)."""
        while True:
            try:
                page, snapshot, preview, canvas = (
                    self._warm_results.get_nowait())
            except queue.Empty:
                break
            except Exception:
                continue
            try:
                key = self._key_for(snapshot, preview)
                if key != self._base_key():
                    continue
                if (page, key) not in self._base_tex_cache:
                    self._base_tex_cache[(page, key)] = (
                        _texture(canvas).get_texture())
                    if (prewarm and not self.pressed and not self.dragging
                            and page != self.page):
                        self._prewarm_dynamic(page)
            except Exception:
                continue

    def _prewarm_dynamic(self, page: str) -> None:
        """Готовит текстуры динамики страницы (тексты/контролы)."""
        saved = {rid: info["alpha"] for rid, info in self.overlays.items()}
        current = self.page
        self.page = page
        try:
            self._refresh(keep_fade=True)
        except Exception:
            pass
        finally:
            self.page = current
        self._refresh(keep_fade=True)
        for rid, alpha in saved.items():
            info = self.overlays.get(rid)
            if info is not None:
                info["alpha"] = alpha

    def _build_base(self, crossfade: bool = False) -> None:
        sprite = self._base_sprite_for(self.page)
        if crossfade and self.base_sprite is not None:
            self.base_prev = self.base_sprite
            self.base_t = 0.0
            sprite.opacity = 0
        else:
            self.base_prev = None
            self.base_t = 1.0
            sprite.opacity = 255
        self.base_sprite = sprite
        self._base_key_value = self._base_key()

    def _switch_page(self, page: str) -> None:
        if page == self.page:
            return
        self._drain_warm(prewarm=False)
        self.page = page
        self._build_base(crossfade=True)
        self._refresh()
        self.fade = 0.25

    # ------------------------------------------------------------ детали
    def _card(self, canvas, x, y, w, h, glow=ACCENT, glow_a=58, radius=16,
              top=PANEL_TOP, bottom=PANEL_BOTTOM, border=PANEL_STROKE):
        def build():
            pad = 30
            cw, chh = w + pad * 2, h + pad * 2
            art = Image.new("RGBA", (cw, chh), (0, 0, 0, 0))
            glow_layer = Image.new("RGBA", (cw, chh), (0, 0, 0, 0))
            ImageDraw.Draw(glow_layer).rounded_rectangle(
                [pad, pad, pad + w - 1, pad + h - 1], radius=radius,
                fill=_rgba(glow, glow_a))
            art = Image.alpha_composite(
                art, glow_layer.filter(ImageFilter.GaussianBlur(22)))
            tight = Image.new("RGBA", (cw, chh), (0, 0, 0, 0))
            ImageDraw.Draw(tight).rounded_rectangle(
                [pad - 2, pad - 2, pad + w + 1, pad + h + 1],
                radius=radius + 2, fill=_rgba(glow, min(255, glow_a * 2)))
            art = Image.alpha_composite(
                art, tight.filter(ImageFilter.GaussianBlur(5)))
            art.alpha_composite(
                _rounded(w, h, radius, top=top, bottom=bottom), (pad, pad))
            highlight = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            ImageDraw.Draw(highlight).line(
                [(radius, 1), (w - radius, 1)],
                fill=(255, 255, 255, 26), width=1)
            art.alpha_composite(highlight, (pad, pad))
            art.alpha_composite(
                _rounded(w, h, radius, outline=border, ow=1), (pad, pad))
            return art, pad

        key = ("card", int(w), int(h), int(radius), _rgba(glow), int(glow_a),
               _rgba(top), _rgba(bottom), _rgba(border))
        art, pad = _cache_img(key, build)
        canvas.alpha_composite(art, (int(x - pad), int(y - pad)))

    def _card_title(self, canvas, x, y, title, accent=ACCENT, size=9.5):
        canvas.alpha_composite(
            _rounded(3, 12, 1.5, fill=accent), (int(x), int(y + 1)))
        _draw_text(canvas, title, x + 11, y - 2, size, (198, 184, 224),
                   "semibold", 1.5)

    def _bake_pill(self, canvas, x, y, w, h, text, color=(36, 27, 52),
                   text_color=TEXT, size=10.5, border=(78, 56, 116, 120),
                   weight="semibold"):
        canvas.alpha_composite(
            _rounded(w, h, h // 2, top=_light(color, 0.10),
                     bottom=_dark(color, 0.20), outline=border),
            (int(x), int(y)))
        _draw_text_center(canvas, text, x + w / 2, y + h / 2, size,
                          text_color, weight)

    # ----------------------------------------------------------- сайдбар
    def _draw_sidebar(self, canvas, draw):
        canvas.alpha_composite(_vgrad(SIDEBAR_W, H, (24, 17, 39),
                                      (10, 7, 17)), (0, 0))
        canvas.alpha_composite(_vgrad(2, H, (170, 90, 250, 140),
                                      (34, 200, 230, 18)), (0, 0))
        draw.line([(SIDEBAR_W - 1, 0), (SIDEBAR_W - 1, H)],
                  fill=(58, 40, 88, 220), width=1)
        draw.line([(SIDEBAR_W - 3, 0), (SIDEBAR_W - 3, H)],
                  fill=(120, 70, 180, 26), width=1)

        canvas.alpha_composite(_logo_image(38), (22, 20))
        _draw_text(canvas, "GENOMA MAP", 72, 20, 15, (246, 241, 255), "bold",
                   0.4)
        _draw_text(canvas, "THE ISLE · EVRIMA", 73, 45, 8.5,
                   (150, 136, 176), "semibold", 1.4)
        version = str(self.state.get("version") or "1.12")
        _draw_text(canvas, f"v{version}", 73, 60, 7.5, (110, 98, 132),
                   "regular", 0.6)

        draw.line([(20, 84), (212, 84)], fill=(52, 38, 80, 190), width=1)
        _draw_text(canvas, "РАЗДЕЛЫ", 22, 96, 7.5, FAINT, "semibold", 1.5)

        for index, (key, title) in enumerate(NAV):
            y = 118 + index * 48
            active = key == self.page
            if active:
                canvas.alpha_composite(
                    _glow(204, 42, 12, ACCENT, blur=14, alpha=95, pad=20),
                    (14 - 20, y - 20))
                canvas.alpha_composite(
                    _rounded(204, 42, 12, top=(196, 118, 255),
                             bottom=(132, 62, 242)), (14, y))
                canvas.alpha_composite(
                    _rounded(3, 18, 1.5, fill=WHITE), (18, y + 12))
            icon_col = WHITE if active else (146, 134, 172)
            canvas.alpha_composite(
                _icon_image(("pin", "bars", "hud", "keys")[index], icon_col, 18),
                (32, y + 12))

        # карточка совета
        canvas.alpha_composite(
            _rounded(200, 118, 14, top=(26, 19, 41), bottom=(19, 14, 31),
                     outline=(66, 48, 98, 110)), (16, 326))
        canvas.alpha_composite(_icon_image("info", (176, 148, 232), 14),
                               (30, 336))
        _draw_text(canvas, "СОВЕТ", 50, 332, 9, (150, 132, 176),
                   "semibold", 1.5)
        _draw_text(canvas, "Клавиши меняются в «Биндах»", 30, 408, 9.5,
                   (120, 108, 144))

        # сервер
        canvas.alpha_composite(
            _rounded(200, 68, 14, top=(25, 19, 40), bottom=(18, 13, 29),
                     outline=(66, 48, 98, 120)), (16, 470))
        _draw_text(canvas, "СЕРВЕР", 44, 482, 9, (150, 132, 176),
                   "semibold", 1.6)

        # выход
        canvas.alpha_composite(
            _rounded(200, 42, 12, top=(46, 24, 36), bottom=(30, 16, 26),
                     outline=(150, 66, 88, 150)), (16, 554))
        canvas.alpha_composite(_icon_image("exit", (255, 172, 178), 16),
                               (32, 567))
        _draw_text(canvas, "Выход", 58, 566, 11.5, (255, 214, 220),
                   "semibold")

        _draw_text(canvas, "made by StarFall", 22, 606, 9, (230, 150, 235))
        _draw_text(canvas, f"GenomaMap {version}", 22, 630, 8,
                   (112, 100, 132))

    # ------------------------------------------------------------- шапка
    def _draw_header(self, canvas, draw):
        title, subtitle = TITLES[self.page]
        canvas.alpha_composite(
            _vgrad(3, 22, ACCENT_HI, PINK), (CONTENT_X, 26))
        _draw_text(canvas, title, CONTENT_X + 14, 18, 20, (246, 242, 255),
                   "semibold", 0.5)
        _draw_text(canvas, subtitle, CONTENT_X + 15, 45, 9,
                   (132, 120, 158), "semibold", 1.5)

        for cx, cw in ((642, 150), (802, 172), (984, 150)):
            canvas.alpha_composite(
                _rounded(cw, 30, 15, top=(24, 18, 37), bottom=(18, 13, 29),
                         outline=(70, 52, 104, 120)), (cx, 28))

        canvas.alpha_composite(
            _rounded(30, 30, 10, top=(30, 22, 46), bottom=(21, 15, 34),
                     outline=(72, 52, 106, 130)), (1142, 28))
        canvas.alpha_composite(_icon_image("cross", (198, 184, 220), 13),
                               (1150, 36))

        # разделитель
        canvas.alpha_composite(
            _hgrad(916, 1, (150, 90, 220, 170), (60, 40, 90, 30)),
            (CONTENT_X, HEADER_H - 2))
        canvas.alpha_composite(
            _hgrad(916, 1, (80, 56, 118, 100), (40, 28, 60, 0)),
            (CONTENT_X, HEADER_H - 1))

    # -------------------------------------------------------------- карта
    def _draw_map(self, canvas, draw):
        x = CONTENT_X
        lw = CARD_LEFT_W
        # hero
        self._card(canvas, x, 108, lw, 160, glow=PINK, glow_a=70)
        self._card_title(canvas, x + 18, 126, "КАРТА", PINK)
        self._draw_radar(canvas, x + 492, 124, 92)
        # кнопки
        canvas.alpha_composite(
            _rounded(232, 48, 14, top=(198, 120, 255),
                     bottom=(132, 62, 242), outline=(226, 170, 255, 170)),
            (x + 18, 204))
        canvas.alpha_composite(
            _rounded(168, 48, 14, top=(39, 29, 58), bottom=(27, 20, 43),
                     outline=(96, 70, 138, 150)), (x + 260, 204))

        # отображение
        self._card(canvas, x, 280, lw, 206, glow=ACCENT, glow_a=44)
        self._card_title(canvas, x + 18, 298, "ОТОБРАЖЕНИЕ")
        _draw_text(canvas, "Только в активном окне игры", x + 18, 332, 12,
                   TEXT)
        _draw_text(canvas, "Скрывать миникарту, когда игра не в фокусе",
                   x + 18, 356, 9.5, DIM)
        draw.line([(x + 18, 382), (x + 556, 382)],
                  fill=(64, 46, 98, 130), width=1)
        _draw_text(canvas, "Задержка скрытия", x + 18, 396, 12, TEXT)
        _draw_text(canvas, "Плавное исчезновение после потери фокуса",
                   x + 18, 418, 9.5, DIM)
        _draw_text(canvas, "0 с", x + 18, 456, 8.5, FAINT)
        _draw_text(canvas, "5 с", x + 408, 456, 8.5, FAINT, align="right")

        # аккаунт
        self._card(canvas, x, 498, lw, 146, glow=CYAN, glow_a=36)
        self._card_title(canvas, x + 18, 516, "АККАУНТ", CYAN)
        _draw_text(canvas, "Steam-аккаунт нужен для друзей и живых меток",
                   x + 18, 536, 9.5, DIM)
        canvas.alpha_composite(
            _rounded(236, 46, 13, top=(26, 62, 76), bottom=(19, 45, 56),
                     outline=(70, 190, 210, 150)), (x + 18, 558))
        canvas.alpha_composite(
            _rounded(44, 30, 9, top=(34, 26, 50), bottom=(25, 18, 40),
                     outline=(76, 56, 114, 130)), (x + 266, 566))

        # превью
        self._draw_preview_card(canvas, draw)

    def _draw_radar(self, canvas, cx, top, size):
        pad = 14

        def build():
            art = Image.new("RGBA", (size + pad * 2, size + pad * 2),
                            (0, 0, 0, 0))
            art.alpha_composite(
                _glow(size, size, size // 2, PINK, blur=30, alpha=42,
                      pad=pad), (0, 0))
            overlay = Image.new("RGBA", (size, size), (0, 0, 0, 0))
            draw = ImageDraw.Draw(overlay)
            c = size / 2
            for radius, alpha in ((size * 0.46, 70), (size * 0.31, 55),
                                  (size * 0.16, 40)):
                draw.ellipse([c - radius, c - radius, c + radius, c + radius],
                             outline=(216, 130, 255, alpha), width=1)
            draw.line([(c, 6), (c, size - 6)],
                      fill=(216, 130, 255, 30), width=1)
            draw.line([(6, c), (size - 6, c)],
                      fill=(216, 130, 255, 30), width=1)
            draw.ellipse([c - 3, c - 3, c + 3, c + 3],
                         fill=(255, 220, 255, 220))
            art.alpha_composite(overlay, (pad, pad))
            return art

        art = _cache_img(("radar", int(size)), build)
        canvas.alpha_composite(
            art, (int(cx - size / 2 - pad), int(top - pad)))

    def _draw_preview_card(self, canvas, draw):
        px, pw = PREVIEW_X, PREVIEW_W
        self._card(canvas, px, 108, pw, H - 108 - 26, glow=ACCENT, glow_a=62)
        self._card_title(canvas, px + 18, 126, "ПРЕДПРОСМОТР", ACCENT)
        if self._preview_present:
            _draw_text(canvas, "LIVE", px + pw - 18, 121, 8.5,
                       (110, 240, 170), "semibold", 1.4, align="right")
        else:
            _draw_text(canvas, "ОЖИДАНИЕ", px + pw - 18, 121, 8.5,
                       (128, 112, 152), "semibold", 1.2, align="right")

        box = (px + 18, 150, pw - 36, 300)
        self.preview_box = box
        canvas.alpha_composite(
            _rounded(box[2], box[3], 12, fill=(10, 9, 18),
                     outline=(64, 48, 96, 130)), (box[0], box[1]))
        if not self._preview_present:
            self._draw_preview_placeholder(canvas, box)

        draw.line([(px + 18, 466), (px + pw - 18, 466)],
                  fill=(64, 46, 98, 120), width=1)
        _draw_text(canvas, "ГОРЯЧИЕ КЛАВИШИ", px + 18, 478, 8.5,
                   (126, 112, 150),
                   "semibold", 1.5)
        rows = (("toggle_visible", "Показать / скрыть", "F8"),
                ("toggle_interactive", "Режим правки", "F9"),
                ("big_map", "Большая карта", "M"),
                ("settings", "Открыть лаунчер", "F10"))
        for index, (action, title, default) in enumerate(rows):
            y = 500 + index * 26
            canvas.alpha_composite(
                _rounded(44, 22, 7, top=(36, 28, 54), bottom=(26, 19, 40),
                         outline=(78, 58, 118, 120)), (px + 18, y))
            _draw_text(canvas, title, px + 72, y + 2, 10, TEXT_SOFT)

        _draw_text(canvas, "Клавиши меняются во вкладке «Бинды»",
                   px + 18, 610, 9.5, (116, 104, 138), align="left")

    def _draw_preview_placeholder(self, canvas, box):
        bx, by, bw, bh = box
        overlay = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        draw.rounded_rectangle([8, 8, bw - 8, bh - 8], radius=10,
                               outline=(86, 62, 124, 90), width=1)
        canvas.alpha_composite(overlay, (bx, by))
        canvas.alpha_composite(_icon_image("pin", (120, 100, 150), 34),
                               (bx + bw // 2 - 17, by + bh // 2 - 52))
        _draw_text_center(canvas, "Ожидание карты", bx + bw // 2,
                          by + bh // 2 + 4, 11.5, (172, 158, 196),
                          "semibold")
        _draw_text_center(canvas, "Запустите миникарту, чтобы увидеть превью",
                          bx + bw // 2, by + bh // 2 + 28, 9.5,
                          (116, 104, 138))

    # -------------------------------------------------------------- статы
    def _draw_stats(self, canvas, draw):
        x = CONTENT_X
        cw = CARD_W
        self._card(canvas, x, 108, cw, 242, glow=ACCENT, glow_a=50)
        self._card_title(canvas, x + 18, 126, "СТАТЫ НА МИНИКАРТЕ")
        self._draw_tiles(canvas, x + 18, 152, cw - 36)

        self._card(canvas, x, 366, cw, 278, glow=PINK, glow_a=42)
        self._card_title(canvas, x + 18, 384, "ОФОРМЛЕНИЕ", PINK)
        _draw_text(canvas, "Стиль отображения", x + 18, 408, 10.5, TEXT_SOFT)
        canvas.alpha_composite(
            _rounded(530, 42, 12, fill=(23, 17, 36),
                     outline=(72, 52, 106, 120)), (x + 18, 432))
        _draw_text(canvas, "Расположение", x + 18, 494, 10.5, TEXT_SOFT)
        canvas.alpha_composite(
            _rounded(530, 42, 12, fill=(23, 17, 36),
                     outline=(72, 52, 106, 120)), (x + 18, 518))
        draw.line([(x + 18, 578), (x + cw - 18, 578)],
                  fill=(64, 46, 98, 130), width=1)
        _draw_text(canvas, "Показывать статы на миникарте", x + 18, 590, 12,
                   TEXT)
        _draw_text(canvas, "Полоски или цифры под картой", x + 18, 614, 9.5,
                   DIM)
        # правая карточка: легенда + пример
        self._draw_stats_side(canvas, draw)

    def _draw_stats_side(self, canvas, draw):
        rx = RIGHT_X
        rw = RIGHT_W
        self._card(canvas, rx, 108, rw, H - 108 - 26, glow=CYAN, glow_a=40)
        self._card_title(canvas, rx + 18, 126, "ЦВЕТА СТАТОВ", CYAN)
        _draw_text(canvas, "Так статы выглядят на карте", rx + 18, 150, 9.5,
                   (150, 138, 176))
        for index, (key, label, short, color) in enumerate(STATS):
            y = 176 + index * 46
            canvas.alpha_composite(_dot_image(color, 10), (rx + 20, y + 2))
            _draw_text(canvas, label, rx + 38, y - 4, 11, TEXT_SOFT)
        draw.line([(rx + 18, 356), (rx + rw - 18, 356)],
                  fill=(64, 46, 98, 120), width=1)
        _draw_text(canvas, "ПРИМЕР НА КАРТЕ", rx + 18, 364, 8.5,
                   (126, 112, 150),
                   "semibold", 1.5)
        self._draw_map_mock(canvas, (rx + 24, 386, rw - 48, 168),
                            accent=(250, 130, 255))

    def _draw_map_mock(self, canvas, box, accent=ACCENT):
        x, y, w, h = box
        w, h = int(w), int(h)

        def build():
            art = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            art.alpha_composite(
                _rounded(w, h, 12, top=(15, 20, 25), bottom=(9, 13, 18),
                         outline=(58, 46, 86, 130)), (0, 0))
            overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            draw = ImageDraw.Draw(overlay)
            # «суша» — несколько мягких пятен
            land = ((0.04, 0.16, 0.52, 0.60), (0.44, 0.10, 0.96, 0.54),
                    (0.22, 0.50, 0.78, 0.96), (0.00, 0.62, 0.38, 1.02),
                    (0.62, 0.58, 1.02, 0.94))
            for x0, y0, x1, y1 in land:
                draw.ellipse([x0 * w, y0 * h, x1 * w, y1 * h],
                             fill=(44, 70, 55, 110))
            overlay = overlay.filter(ImageFilter.GaussianBlur(5))
            draw = ImageDraw.Draw(overlay)
            for gx in range(1, 4):
                draw.line([(w * gx / 4, 0), (w * gx / 4, h)],
                          fill=(120, 108, 150, 22), width=1)
            for gy in range(1, 3):
                draw.line([(0, h * gy / 3), (w, h * gy / 3)],
                          fill=(120, 108, 150, 22), width=1)
            draw.ellipse([w * 0.52, h * 0.40, w * 0.52 + 8, h * 0.40 + 8],
                         fill=(64, 226, 255, 255))
            draw.ellipse([w * 0.52 - 4, h * 0.40 - 4,
                          w * 0.52 + 12, h * 0.40 + 12],
                         outline=(64, 226, 255, 110), width=1)
            # метки друзей
            for mx, my in ((0.22, 0.34), (0.74, 0.62), (0.36, 0.78)):
                draw.ellipse([mx * w - 2.5, my * h - 2.5, mx * w + 2.5,
                              my * h + 2.5], fill=(142, 240, 130, 210))
            art.alpha_composite(overlay, (0, 0))
            return art

        art = _cache_img(("mapmock", w, h), build)
        canvas.alpha_composite(art, (int(x), int(y)))

    def _draw_tiles(self, canvas, x, y, total_w, tile_h=78, gap=14):
        """4 плитки 2x2 (статы / HUD)."""
        tile_w = (total_w - gap) // 2
        for index, (key, label, short, color) in enumerate(STATS):
            col = index % 2
            row = index // 2
            tx = x + col * (tile_w + gap)
            ty = y + row * (tile_h + gap)

            def build(label=label, short=short, color=color):
                art = Image.new("RGBA", (tile_w + 32, tile_h + 32),
                                (0, 0, 0, 0))
                art.alpha_composite(
                    _glow(tile_w, tile_h, 14, color, blur=12, alpha=30,
                          pad=16), (0, 0))
                art.alpha_composite(
                    _rounded(tile_w, tile_h, 14, top=TILE_TOP,
                             bottom=TILE_BOTTOM, outline=TILE_STROKE),
                    (16, 16))
                art.alpha_composite(_icon_image("spark", color, 16),
                                    (30, 32))
                _draw_text(art, label, 56, 28, 12, TEXT)
                _draw_text(art, short, tile_w - 70, 31, 9,
                           _mix(color, (255, 255, 255), 0.35), "semibold")
                return art

            art = _cache_img(("tileart", index, tile_w, tile_h), build)
            canvas.alpha_composite(art, (tx - 16, ty - 16))

    # ---------------------------------------------------------------- HUD
    def _draw_hud(self, canvas, draw):
        x = CONTENT_X
        cw = CARD_W
        self._card(canvas, x, 108, cw, 244, glow=ACCENT, glow_a=52)
        self._card_title(canvas, x + 18, 126, "HUD-ПАНЕЛЬ")
        _draw_text(canvas, "Показывать HUD со статами", x + 18, 150, 12, TEXT)
        _draw_text(canvas, "Отдельная плашка в углу экрана", x + 18, 170,
                   9.5, DIM)
        draw.line([(x + 18, 196), (x + cw - 18, 196)],
                  fill=(64, 46, 98, 130), width=1)
        _draw_text(canvas, "Стиль панели", x + 18, 208, 12, TEXT)
        canvas.alpha_composite(
            _rounded(530, 42, 12, fill=(23, 17, 36),
                     outline=(72, 52, 106, 120)), (x + 18, 230))
        _draw_text(canvas, "Ширина панели", x + 18, 286, 12, TEXT)
        _draw_text(canvas, "180 px", x + 18, 328, 8.5, FAINT)
        _draw_text(canvas, "360 px", x + 408, 328, 8.5, FAINT, align="right")

        self._card(canvas, x, 362, cw, 212, glow=PINK, glow_a=40)
        self._card_title(canvas, x + 18, 380, "СТАТЫ В HUD", PINK)
        self._draw_tiles(canvas, x + 18, 400, cw - 36, tile_h=76, gap=10)

        self._card(canvas, x, 584, cw, 60, glow=CYAN, glow_a=34)
        _draw_text(canvas, "ПОДСКАЗКА", x + 18, 592, 9.5, (126, 112, 150),
                   "semibold", 1.5)
        _draw_text(canvas, "Плашку можно перетащить мышью; позиции строк "
                   "запоминаются.", x + 18, 616, 9.5, TEXT_SOFT)

        self._draw_hud_side(canvas, draw)

    def _draw_hud_side(self, canvas, draw):
        rx = RIGHT_X
        rw = RIGHT_W
        self._card(canvas, rx, 108, rw, H - 108 - 26, glow=ACCENT, glow_a=40)
        self._card_title(canvas, rx + 18, 126, "ПРЕДПРОСМОТР HUD", ACCENT)
        _draw_text(canvas, "Так панель выглядит поверх игры", rx + 18, 150,
                   9.5, (150, 138, 176))
        self._draw_game_backdrop(canvas, (rx + 18, 176, rw - 36, 380))
        _draw_text(canvas, "Панель перетаскивается мышью.", rx + 18, 588,
                   9.5, (150, 138, 176))
        _draw_text(canvas, "Позиции строк запоминаются.", rx + 18, 610,
                   9.5, (150, 138, 176))

    def _draw_game_backdrop(self, canvas, box):
        x, y, w, h = box
        w, h = int(w), int(h)

        def build():
            art = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            art.alpha_composite(
                _rounded(w, h, 14, top=(14, 15, 20), bottom=(8, 9, 13),
                         outline=(74, 58, 106, 120)), (0, 0))
            overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            draw = ImageDraw.Draw(overlay)
            # земля / горизонт
            draw.rectangle([0, h * 0.60, w, h], fill=(16, 22, 20, 170))
            draw.line([(0, h * 0.60), (w, h * 0.60)],
                      fill=(126, 160, 140, 30), width=1)
            for shape in ((0.02, 0.64, 0.40, 1.02), (0.24, 0.52, 0.68, 0.90),
                          (0.60, 0.70, 1.02, 1.04), (0.52, 0.40, 0.90, 0.62),
                          (0.16, 0.30, 0.44, 0.46)):
                draw.ellipse([shape[0] * w, shape[1] * h, shape[2] * w,
                              shape[3] * h], fill=(30, 44, 36, 105))
            overlay = overlay.filter(ImageFilter.GaussianBlur(7))
            draw = ImageDraw.Draw(overlay)
            for gx in range(1, 4):
                draw.line([(w * gx / 4, 0), (w * gx / 4, h)],
                          fill=(150, 130, 190, 16), width=1)
            for gy in range(1, 4):
                draw.line([(0, h * gy / 4), (w, h * gy / 4)],
                          fill=(150, 130, 190, 16), width=1)
            draw.line([(w / 2 - 13, h / 2), (w / 2 + 13, h / 2)],
                      fill=(255, 255, 255, 46), width=1)
            draw.line([(w / 2, h / 2 - 13), (w / 2, h / 2 + 13)],
                      fill=(255, 255, 255, 46), width=1)
            draw.ellipse([w / 2 - 7, h / 2 - 7, w / 2 + 7, h / 2 + 7],
                         outline=(255, 255, 255, 34), width=1)
            art.alpha_composite(overlay, (0, 0))
            vignette = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            ImageDraw.Draw(vignette).rounded_rectangle(
                [-6, -6, w + 5, h + 5], radius=16,
                outline=(0, 0, 0, 120), width=10)
            art.alpha_composite(
                vignette.filter(ImageFilter.GaussianBlur(4)), (0, 0))
            return art

        art = _cache_img(("gbackdrop", w, h), build)
        canvas.alpha_composite(art, (int(x), int(y)))

    # -------------------------------------------------------------- бинды
    BINDS_LEFT = (
        ("toggle_visible", "Показать / скрыть", "F8"),
        ("toggle_interactive", "Режим правки", "F9"),
        ("big_map", "Большая карта", "M"),
        ("zoom_in", "Приблизить", "F3"),
        ("zoom_out", "Отдалить", "F2"),
        ("follow", "Слежение за игроком", "F1"),
    )
    BINDS_RIGHT = (
        ("settings", "Открыть лаунчер", "F10"),
        ("login", "Вход в Steam", "F5"),
        ("calibrate", "Калибровка", "F11"),
        ("toggle_grid", "Сетка координат", "F4"),
        ("quit", "Выход", "F12"),
    )

    def _draw_binds(self, canvas, draw):
        x = CONTENT_X
        cw = CARD_W
        self._card(canvas, x, 108, cw, 404, glow=ACCENT, glow_a=52)
        self._card_title(canvas, x + 18, 126, "УПРАВЛЕНИЕ КАРТОЙ")
        _draw_text(canvas, "Нажмите на клавишу справа, чтобы изменить.",
                   x + 18, 150, 9.5, (150, 138, 176))
        for index, (action, title, default) in enumerate(self.BINDS_LEFT):
            y = 176 + index * 56
            canvas.alpha_composite(self._bind_row_bg(cw - 36), (x + 18, y))
            _draw_text(canvas, title, x + 34, y + 12, 11.5, TEXT)

        rx = RIGHT_X
        rw = RIGHT_W
        self._card(canvas, rx, 108, rw, 404, glow=CYAN, glow_a=44)
        self._card_title(canvas, rx + 18, 126, "ИНТЕРФЕЙС", CYAN)
        _draw_text(canvas, "Работает при активном окне игры.", rx + 18, 150,
                   9.5, (150, 138, 176))
        for index, (action, title, default) in enumerate(self.BINDS_RIGHT):
            y = 176 + index * 56
            canvas.alpha_composite(self._bind_row_bg(rw - 36), (rx + 18, y))
            _draw_text(canvas, title, rx + 34, y + 12, 11.5, TEXT)
        _draw_text(canvas, "Esc — очистить назначение.", rx + 18, 470, 9.5,
                   (126, 112, 150))

        self._card(canvas, x, 528, 916, 116, glow=PINK, glow_a=34)
        self._card_title(canvas, x + 18, 546, "КАК ЭТО РАБОТАЕТ", PINK)
        _draw_text(canvas, "1. Нажмите на клавишу справа от действия — она "
                   "подсветится.", x + 18, 572, 10, TEXT_SOFT)
        _draw_text(canvas, "2. Нажмите нужную клавишу на клавиатуре. "
                   "Изменения применяются сразу.", x + 18, 596, 10, TEXT_SOFT)

    def _bind_row_bg(self, w):
        def build():
            return _rounded(w, 44, 12, top=(30, 22, 49),
                            bottom=(23, 17, 38), outline=(66, 48, 98, 100))

        return _cache_img(("bindrow", int(w)), build)

    # ------------------------------------------------------------ динамика
    def _label(self, text, x, top, size, color, weight="regular",
               align="left", alpha=255, tracking=0.0, ref=None):
        sprite = _text_sprite(text, size, color, weight, tracking)
        if align == "center":
            x -= sprite.image.width / 2
        elif align == "right":
            x -= sprite.image.width
        sprite.x = int(round(x))
        sprite.y = int(round(H - top - sprite.image.height))
        self.texts.append(sprite)
        self._alpha[id(sprite)] = alpha
        sprite.opacity = int(alpha * self.fade)
        if ref:
            self._text_refs[ref] = {
                "spr": sprite, "x": x, "top": top, "size": size,
                "color": color, "weight": weight, "align": align,
                "tracking": tracking, "alpha": alpha,
            }
        return sprite

    def _label_c(self, text, cx, cy, size, color, weight="regular",
                 alpha=255, tracking=0.0, ref=None):
        sprite = _text_sprite(text, size, color, weight, tracking)
        sprite.x = int(round(cx - sprite.image.width / 2))
        sprite.y = int(round(H - cy - sprite.image.height / 2))
        self.texts.append(sprite)
        self._alpha[id(sprite)] = alpha
        sprite.opacity = int(alpha * self.fade)
        if ref:
            self._text_refs[ref] = {
                "spr": sprite, "x": cx - sprite.image.width / 2,
                "top": cy - sprite.image.height / 2, "size": size,
                "color": color, "weight": weight, "align": "left",
                "tracking": tracking, "alpha": alpha,
            }
        return sprite

    def _set_text(self, ref, text):
        info = self._text_refs.get(ref)
        if info is None:
            return
        sprite = _text_sprite(text, info["size"], info["color"],
                              info["weight"], info["tracking"])
        sprite.x = int(round(info["x"]))
        sprite.y = int(round(H - info["top"] - sprite.image.height))
        try:
            index = self.texts.index(info["spr"])
            self.texts[index] = sprite
        except ValueError:
            self.texts.append(sprite)
        self._alpha.pop(id(info["spr"]), None)
        self._alpha[id(sprite)] = info["alpha"]
        sprite.opacity = int(info["alpha"] * self.fade)
        info["spr"] = sprite

    def _ctrl(self, key, builder, x, top, alpha=255):
        sprite = _sprite(key, builder)
        sprite.x = int(round(x))
        sprite.y = int(round(H - top - sprite.image.height))
        self.ctrl.append(sprite)
        self._alpha[id(sprite)] = alpha
        sprite.opacity = int(alpha * self.fade)
        return sprite

    def _icon(self, name, color, size, x, top, alpha=255):
        key = ("icon", name, _rgba(color), size)

        def build():
            return _icon_image(name, color, size)

        sprite = _sprite(key, build)
        sprite.x = int(round(x))
        sprite.y = int(round(H - top - sprite.image.height))
        self.texts.append(sprite)
        self._alpha[id(sprite)] = alpha
        sprite.opacity = int(alpha * self.fade)
        return sprite

    def _dot(self, x, top, color, size=8, alpha=255):
        key = ("dot", _rgba(color), size)

        def build():
            return _dot_image(color, size)

        sprite = _sprite(key, build)
        sprite.x = int(round(x))
        sprite.y = int(round(H - top - size))
        self.ctrl.append(sprite)
        self._alpha[id(sprite)] = alpha
        sprite.opacity = int(alpha * self.fade)
        return sprite

    def _hit(self, x, y, w, h, action, data=None, radius=12, color=ACCENT,
             hover=26, press=44, overlay=True, pulse=False,
             overlay_rect=None, overlay_style="fill"):
        data = data or {}
        serial = {key: value for key, value in data.items()
                  if isinstance(value, (str, int, float, bool)) or value is None}
        rid = f"{action}|{json.dumps(serial, sort_keys=True)}"
        entry = {"id": rid, "x": x, "y": y, "w": w, "h": h,
                 "action": action, "data": data}
        self.widgets.append(entry)
        if overlay:
            ox, oy, ow_, oh_, orad = overlay_rect or (x, y, w, h, radius)
            ow_i, oh_i = int(round(ow_)), int(round(oh_))
            orad_i = int(round(orad))
            key = ("ov", ow_i, oh_i, orad_i, _rgba(color), overlay_style)

            def build_overlay():
                ring = _rounded(ow_i, oh_i, orad_i,
                                outline=(255, 255, 255,
                                         235 if overlay_style == "ring"
                                         else 120),
                                ow=1.3 if overlay_style == "ring" else 1.2)
                if overlay_style == "ring":
                    return ring
                base = _rounded(ow_i, oh_i, orad_i, fill=color)
                return Image.alpha_composite(base, ring)

            sprite = _sprite(key, build_overlay)
            sprite.x = int(round(ox))
            sprite.y = int(round(H - oy - oh_i))
            info = {"spr": sprite, "alpha": 0.0, "hover": hover,
                    "press": press, "pulse": pulse}
            previous = self._prev_overlays.get(rid)
            if previous is not None:
                info["alpha"] = previous["alpha"]
            sprite.opacity = int(info["alpha"])
            self.overlays[rid] = info
        return entry

    def _toggle(self, rid, x, top, on, w=52, h=28):
        track = self._ctrl(
            ("track", w, h, bool(on)),
            (lambda: _rounded(w, h, h // 2,
                              top=(206, 128, 255) if on else (52, 41, 74),
                              bottom=(150, 70, 240) if on else (37, 28, 56),
                              outline=(226, 170, 255, 70) if on
                              else (84, 66, 112, 90))),
            x, top)
        size = h - 6
        knob = self._ctrl(("knob", size),
                          (lambda: _knob_image(size)), x + 3, top + 3)
        x0 = x + 3
        x1 = x + w - 3 - size
        previous = self._toggle_prev.get(rid)
        start = previous if previous is not None else on
        pos = 1.0 if start else 0.0
        knob.x = int(round(x0 + (x1 - x0) * pos))
        self.toggle_anims.append({"spr": knob, "x0": x0, "x1": x1,
                                  "pos": pos, "target": 1.0 if on else 0.0})
        self._toggle_prev[rid] = on
        return track, knob

    def _slider(self, rid, x, top, w, ratio, data):
        self._ctrl(("sltrack", w), lambda: _rounded(w, 8, 4, fill=(45, 35, 62)),
                   x, top)
        fill = self._ctrl(
            ("slfill", w), lambda: _rounded(w, 8, 4, top=_light(ACCENT, 0.30),
                                            bottom=ACCENT_LO), x, top)
        fill.scale_x = max(0.01, ratio)
        size = 18
        knob = self._ctrl(("knob", size), lambda: _knob_image(size),
                          x + w * ratio - size / 2, top + 4 - size / 2)
        self.sliders[rid] = {"x": x, "top": top, "w": w, "fill": fill,
                             "knob": knob, "size": size, "data": data,
                             "value": data["value"]}
        self._hit(x, top - 12, w, 32, "slider", data, radius=14,
                  overlay=False)

    def _apply_slider(self, rid, value):
        info = self.sliders.get(rid)
        if not info:
            return
        data = info["data"]
        lo, hi = float(data["min"]), float(data["max"])
        span = max(0.0001, hi - lo)
        ratio = max(0.0, min(1.0, (value - lo) / span))
        info["value"] = value
        info["fill"].scale_x = max(0.01, ratio)
        info["knob"].x = int(round(info["x"] + ratio * info["w"]
                                   - info["size"] / 2))
        info["knob"].y = int(round(H - info["top"] - 4
                                   - info["size"] / 2))
        self._set_text(rid + "_val", data["format"](value))

    def _segment(self, rid, x, top, w, h, options, current, action):
        span = w - 6
        ow = span / len(options)
        active = 0
        for index, (value, label) in enumerate(options):
            if str(value) == str(current):
                active = index
        sel_w = int(round(ow))
        self._ctrl(("segsel", sel_w, h - 6),
                   lambda: _rounded(sel_w, h - 6, 9,
                                    top=_light(ACCENT, 0.10),
                                    bottom=ACCENT_LO,
                                    outline=(226, 170, 255, 130)),
                   x + 3 + active * ow, top + 3)
        for index, (value, label) in enumerate(options):
            self._label_c(label, x + 3 + (index + 0.5) * ow, top + h / 2,
                          11, WHITE if index == active else TEXT_SOFT,
                          "semibold" if index == active else "regular")
            self._hit(x + 3 + index * ow, top + 3, ow, h - 6, action,
                      {"value": value}, radius=9,
                      color=WHITE if index != active else ACCENT, hover=16,
                      press=30)

    # ------------------------------------------------------------ refresh
    def _refresh(self, keep_fade=False):
        self._prev_overlays = self.overlays
        self.overlays = {}
        self.ctrl = []
        self.texts = []
        self.widgets = []
        self.sliders = {}
        self.toggle_anims = []
        self.pulses = []
        self._alpha = {}
        self._text_refs = {}
        self.preview_sprite = None
        if not keep_fade:
            self.fade = 0.25

        self._dynamic_common()
        if self.page == "map":
            self._dynamic_map()
        elif self.page == "stats":
            self._dynamic_stats()
        elif self.page == "hud":
            self._dynamic_hud()
        else:
            self._dynamic_binds()
        self._update_hover()

    def _dynamic_common(self):
        state = self.state
        status = _status_texts(state)

        # навигация
        for index, (key, title) in enumerate(NAV):
            y = 118 + index * 48
            active = key == self.page
            self._label(title, 58, y + 9, 12.5,
                        WHITE if active else TEXT_SOFT,
                        "semibold" if active else "regular")
            if not active:
                self._hit(14, y, 204, 42, "page", {"page": key},
                          radius=12, color=WHITE, hover=14, press=26)

        # сервер в сайдбаре
        self._dot(28, 504, status["server_color"], 8)
        self._label(status["server_short"], 42, 498, 11.5,
                    status["server_color"], "semibold")

        # карточка совета -> бинды
        self._hit(16, 326, 200, 118, "page", {"page": "binds"}, radius=14,
                  color=WHITE, hover=10, press=20)
        hotkeys = self.state.get("hotkeys") or {}
        self._label(
            f"{key_label(hotkeys.get('settings', 'F10'))} — открыть лаунчер",
            30, 358, 10, TEXT_SOFT)
        self._label(
            f"{key_label(hotkeys.get('quit', 'F12'))} — выйти из приложения",
            30, 382, 10, TEXT_SOFT)

        # чипы в шапке
        self._dot(656, 39, status["game_color"], 8)
        self._label(status["game_text"], 668, 32, 10, status["game_color"],
                    "semibold")
        self._dot(816, 39, status["map_color"], 8)
        self._label(status["map_status"], 828, 32, 10, status["map_color"],
                    "semibold")
        self._dot(998, 39, status["server_color"], 8)
        self._label(status["server_long"], 1010, 32, 10,
                    status["server_color"], "semibold")

        # выход в сайдбаре
        self._hit(16, 554, 200, 42, "quit_launcher", radius=12,
                  color=RED, hover=34, press=56)

        # закрыть
        self._hit(1142, 28, 30, 30, "close_launcher", radius=10,
                  color=RED, hover=46, press=72)

    def _dynamic_map(self):
        state = self.state
        x = CONTENT_X
        started = _bool(state.get("map_started"))
        edit = _bool(state.get("edit_mode"))
        status = _status_texts(state)

        headline = "Миникарта активна" if started else "Миникарта выключена"
        self._label(headline, x + 18, 142, 17,
                    TEXT if started else (214, 204, 236), "semibold")
        sub = ("Карта открыта поверх игры"
               if started else "Нажмите «Запустить карту» или F8")
        self._label(sub, x + 18, 174, 10, TEXT_SOFT)

        self._hit(x + 18, 204, 232, 48, "toggle_map", radius=14,
                  color=WHITE, hover=40, press=64)
        self._icon("stop" if started else "play", WHITE, 16, x + 36, 220)
        self._label_c("Закрыть миникарту" if started else "Запустить карту",
                      x + 140, 228, 12.5, WHITE, "semibold")

        self._hit(x + 260, 204, 168, 48, "edit", radius=14,
                  color=ACCENT_HI, hover=34, press=54)
        self._icon("edit", (226, 208, 250), 14, x + 280, 221)
        self._label_c("Готово" if edit else "Двигать карту",
                      x + 358, 228, 11.5, (232, 224, 250), "semibold")

        # отображение
        self._hit(x + 18, 318, 556, 52, "set_game_only", radius=12,
                  color=WHITE, hover=110, press=150, overlay_style="ring",
                  overlay_rect=(x + 501, 327, 58, 34, 17))
        self._toggle("game_only", x + 504, 330, _bool(state.get("game_only")))

        delay = float(state.get("hide_delay", 1.5) or 0)
        local = self._local.get("delay")
        if local and local[1] > time.time():
            delay = float(local[0])
        delay = max(0.0, min(5.0, delay))
        ratio = delay / 5.0
        data = {"min": 0.0, "max": 5.0, "step": 0.1, "cmd": "set_delay",
                "x": x + 18, "w": 390, "value": delay,
                "format": (lambda v: f"{v:.1f} с"), "cast": float,
                "rid": "delay"}
        self._slider("delay", x + 18, 442, 390, ratio, data)
        self._ctrl(
            ("valuepill", 108, 26),
            lambda: _rounded(108, 26, 13, top=(48, 32, 70),
                             bottom=(33, 23, 49),
                             outline=(122, 82, 172, 130)),
            x + 430, 430)
        self._label_c(f"{delay:.1f} с", x + 484, 443, 11, TEXT, "semibold",
                      ref="delay_val")

        # аккаунт
        self._hit(x + 18, 558, 236, 46, "login", radius=13,
                  color=WHITE, hover=30, press=48)
        self._icon("steam", (170, 242, 252), 18, x + 36, 572)
        self._label_c("Войти через Steam", x + 146, 581, 11.5,
                      (232, 250, 255), "semibold")
        hotkeys = self.state.get("hotkeys") or {}
        login_key = key_label(hotkeys.get("login", "F5"))
        self._label_c(login_key, x + 288, 581, 9.5, TEXT_SOFT, "semibold")
        self._label(f"Вход также по клавише {login_key}", x + 18, 618, 9.5,
                    (116, 104, 138))
        # подписи клавиш в футере превью
        preview_rows = (("toggle_visible", "F8"),
                        ("toggle_interactive", "F9"),
                        ("big_map", "M"),
                        ("settings", "F10"))
        for index, (action, default) in enumerate(preview_rows):
            y = 500 + index * 26
            self._label_c(key_label(hotkeys.get(action, default)),
                          PREVIEW_X + 40, y + 11, 9.5,
                          (216, 200, 246), "semibold")

        if self._preview_present:
            live = self._dot(PREVIEW_X + PREVIEW_W - 62, 126,
                             (110, 240, 170), 7)
            self.pulses.append({"spr": live, "base": 130,
                                "amp": 110, "speed": 3.4, "phase": 0.0})

        # превью спрайт
        self.preview_box = (PREVIEW_X + 18, 150, PREVIEW_W - 36, 300)
        self._place_preview()
        self.preview_box = None

        if self.preview_sprite is not None:
            self.ctrl.append(self.preview_sprite)
            self._alpha[id(self.preview_sprite)] = 255
            self.preview_sprite.opacity = int(255 * self.fade)

    def _dynamic_stats(self):
        state = self.state
        x = CONTENT_X
        stats = state.get("stats") or {}
        style = str(state.get("style") or "bars")
        position = str(state.get("position") or "caption")
        show = _bool(state.get("show_stats"))

        tile_w = (CARD_W - 36 - 16) // 2
        tile_h = 78
        for index, (key, label, short, color) in enumerate(STATS):
            col = index % 2
            row = index // 2
            tx = x + 18 + col * (tile_w + 16)
            ty = 152 + row * (tile_h + 14)
            on = _bool(stats.get(key))
            self._hit(tx, ty, tile_w, tile_h, "set_stat", {"key": key},
                      radius=14, color=color, hover=12, press=24)
            self._toggle(f"stat_{key}", tx + tile_w - 66, ty + 25, on)
            self._label("Показывается" if on else "Скрыто", tx + 40, ty + 36,
                        9.5, GREEN if on else (138, 126, 160))

        self._segment("style", x + 18, 432, 530, 42,
                      (("bars", "Полоски"), ("numbers", "Цифры")), style,
                      "set_style")
        self._segment("position", x + 18, 518, 530, 42,
                      (("caption", "Под картой"), ("panel", "Панелью")),
                      position, "set_position")

        self._hit(x + 18, 584, 530, 48, "set_show_stats", radius=12,
                  color=WHITE, hover=110, press=150, overlay_style="ring",
                  overlay_rect=(x + 501, 591, 58, 34, 17))
        self._toggle("show_stats", x + 504, 594, show)
        self._dyn_stats_side()

    def _dyn_stats_side(self):
        state = self.state
        rx = RIGHT_X
        rw = RIGHT_W
        ratios = (0.78, 0.56, 0.9, 0.42)
        style = str(state.get("style") or "bars")
        for index, (key, label, short, color) in enumerate(STATS):
            y = 176 + index * 46
            if style == "numbers":
                self._label(f"{ratios[index] * 100:.0f}%",
                            rx + rw - 18, y - 4, 11, TEXT,
                            "semibold", align="right")
            else:
                self._bar(rx + 150, y + 1, 100, ratios[index], color, h=8)

        map_x, map_y, map_w, map_h = rx + 24, 386, rw - 48, 168
        position = str(state.get("position") or "caption")
        show = _bool(state.get("show_stats"))
        chosen = [item for item in STATS
                  if _bool((state.get("stats") or {}).get(item[0]))]
        if not show:
            self._label_c("Статы скрыты", map_x + map_w / 2,
                          map_y + map_h / 2 + 52, 9.5,
                          (150, 138, 176), "semibold")
            self._label("Включите статы в левой панели", rx + 18, 570, 9.5,
                        (150, 138, 176))
        elif not chosen:
            self._label_c("Нет выбранных статов", map_x + map_w / 2,
                          map_y + map_h / 2 + 52, 9.5,
                          (150, 138, 176), "semibold")
            self._label("Отметьте статы в левой панели", rx + 18, 570, 9.5,
                        (150, 138, 176))
        elif position == "caption":
            self._dyn_stat_strip(map_x + 8, map_y + map_h - 44,
                                 map_w - 16, 36, compact=True)
            self._label("Статы рисуются прямо под картой", rx + 18, 564,
                        9.5, (150, 138, 176))
            self._label("Формат: полоски или цифры", rx + 18, 586, 9.5,
                        (150, 138, 176))
            self._label("Включается в левой панели", rx + 18, 608, 9.5,
                        (150, 138, 176))
        else:
            self._dyn_stat_strip(map_x + 8, 562, map_w - 16, 52,
                                 compact=False)
            self._label("Панель появляется отдельным блоком", rx + 18, 622,
                        9.5, (150, 138, 176))

    def _dyn_stat_strip(self, x, y, w, h, compact=True):
        ratios = (0.78, 0.56, 0.9, 0.42)
        style = str(self.state.get("style") or "bars")
        stats = self.state.get("stats") or {}
        rows = [item for item in STATS if _bool(stats.get(item[0]))]
        w_i, h_i = int(round(w)), int(round(h))
        self._ctrl(("dynstrip", w_i, h_i),
                   lambda: _rounded(w_i, h_i, 10, fill=(13, 12, 22),
                                    outline=(58, 44, 86, 120)),
                   x, y)
        if compact:
            for index, (key, label, short, color) in enumerate(rows[:4]):
                col = index % 2
                row = index // 2
                cx = x + 10 + col * (w / 2 - 2)
                cy = y + 8 + row * 14
                self._label(short, cx, cy - 1, 7.5, color, "semibold")
                if style == "numbers":
                    self._label(f"{ratios[index] * 100:.0f}%",
                                cx + w / 2 - 22, cy - 1, 7.5,
                                (220, 212, 236), "semibold", align="right")
                else:
                    self._bar(cx + 20, cy + 1, w / 2 - 56,
                              ratios[index], color, h=5)
        else:
            for index, (key, label, short, color) in enumerate(rows[:4]):
                cy = y + 8 + index * 12
                self._label(short, x + 10, cy - 2, 7.5, color, "semibold")
                if style == "numbers":
                    self._label(f"{ratios[index] * 100:.0f}%",
                                x + w - 12, cy - 2, 7.5,
                                (220, 212, 236), "semibold", align="right")
                else:
                    self._bar(x + 26, cy, w - 74, ratios[index], color, h=5)

    def _dynamic_hud(self):
        state = self.state
        x = CONTENT_X
        hud = state.get("hud") or {}
        stats = hud.get("stats") or {}
        enabled = _bool(hud.get("enabled"))
        style = str(hud.get("style") or "panel")
        if style not in ("panel", "clean"):
            style = "panel"
        width = int(hud.get("width", 210) or 210)
        local = self._local.get("hudw")
        if local and local[1] > time.time():
            width = int(local[0])
        width = max(180, min(360, width))

        # тумблер + аккуратный ховер только вокруг самого контрола
        self._hit(x + 18, 140, 530, 52, "set_hud_enabled", radius=12,
                  color=WHITE, hover=110, press=150, overlay_style="ring",
                  overlay_rect=(x + 501, 145, 58, 34, 17))
        self._toggle("hud_enabled", x + 504, 148, enabled)

        self._segment("hudstyle", x + 18, 230, 530, 42,
                      (("panel", "Панель"), ("clean", "Без фона")), style,
                      "set_hud_style")

        ratio = (width - 180) / 180.0
        data = {"min": 180, "max": 360, "step": 10, "cmd": "set_hud_width",
                "x": x + 18, "w": 390, "value": width,
                "format": (lambda v: f"{int(v)} px"), "cast": int,
                "rid": "hudw"}
        self._slider("hudw", x + 18, 316, 390, ratio, data)
        self._ctrl(
            ("valuepill", 108, 26),
            lambda: _rounded(108, 26, 13, top=(48, 32, 70),
                             bottom=(33, 23, 49),
                             outline=(122, 82, 172, 130)),
            x + 430, 304)
        self._label_c(f"{width} px", x + 484, 317, 11, TEXT, "semibold",
                      ref="hudw_val")

        tile_w = (CARD_W - 36 - 10) // 2
        tile_h = 76
        for index, (key, label, short, color) in enumerate(STATS):
            col = index % 2
            row = index // 2
            tx = x + 18 + col * (tile_w + 10)
            ty = 400 + row * (tile_h + 10)
            on = _bool(stats.get(key))
            self._hit(tx, ty, tile_w, tile_h, "set_hud_stat", {"key": key},
                      radius=14, color=color, hover=12, press=24)
            self._toggle(f"hudstat_{key}", tx + tile_w - 66, ty + 24, on)
            self._label("Показывается" if on else "Скрыто", tx + 40, ty + 36,
                        9.5, GREEN if on else (138, 126, 160))

        # макет HUD поверх «игры»
        back_x, back_y = RIGHT_X + 18, 176
        rows = [item for item in STATS if _bool(stats.get(item[0]))]
        panel_w = int(round(160 + (width - 180) / 180.0 * 80))
        panel_h = 44 + max(1, len(rows)) * 56 + 14
        px = back_x + 14
        py = back_y + 14
        body = style == "panel"
        if body:
            self._ctrl(("hudpanel", panel_w, panel_h),
                       lambda: _rounded(panel_w, panel_h, 14,
                                        top=(21, 16, 32), bottom=(12, 10, 19),
                                        outline=(88, 64, 126, 150)),
                       px, py)
            self._ctrl(("hudline", panel_w - 24, 2),
                       lambda: _rounded(panel_w - 24, 2, 1,
                                        fill=(126, 88, 186, 90)),
                       px + 12, py + 2)
            self._label("HUD", px + 12, py + 10, 8, (158, 134, 194),
                        "semibold", tracking=1.2)
        top = py + 34 if body else py + 4
        pad = 12 if body else 2
        for index, (key, label, short, color) in enumerate(rows[:4]):
            ry = top + index * 56
            self._dot(px + pad, ry, color, 7)
            self._label(label, px + pad + 12, ry - 7, 9.5, TEXT_SOFT)
            self._label(f"{(0.8, 0.62, 0.9, 0.45)[index] * 100:.0f}%",
                        px + panel_w - pad, ry - 7, 8.5, TEXT, "semibold",
                        align="right")
            self._bar(px + pad, ry + 16, panel_w - 2 * pad,
                      (0.8, 0.62, 0.9, 0.45)[index], color, h=6)
        if not rows:
            self._label_c("Нет выбранных статов", px + panel_w / 2, py + 54,
                          9, (150, 136, 174), "semibold")
        if not enabled:
            veil_h = panel_h if body else max(80, 30 + len(rows) * 56)
            self._ctrl(("hudveil", panel_w, veil_h),
                       lambda: _rounded(panel_w, veil_h, 14,
                                        fill=(8, 6, 14, 200)), px, py)
            self._ctrl(("hudveilpill", panel_w - 24, 28),
                       lambda: _rounded(panel_w - 24, 28, 14,
                                        fill=(15, 11, 24, 245),
                                        outline=(120, 84, 168, 120)),
                       px + 12, py + veil_h / 2 - 14)
            self._label_c("HUD выключен", px + panel_w / 2,
                          py + veil_h / 2, 10.5, (214, 198, 234),
                          "semibold")
        self._label_c(f"Ширина: {width} px · строк: {len(rows)}",
                      RIGHT_X + RIGHT_W / 2, 566, 10, TEXT_SOFT, "semibold")

    def _bar(self, x, top, w, ratio, color, h=6):
        w_i = max(6, int(round(w)))
        self._ctrl(("bartrack", w_i, h),
                   lambda: _rounded(w_i, h, h // 2, fill=(44, 34, 62)),
                   x, top)
        fill = self._ctrl(("barfill", w_i, h, _rgba(color)),
                          lambda: _rounded(w_i, h, h // 2,
                                           top=_light(color, 0.35),
                                           bottom=color), x, top)
        fill.scale_x = max(0.03, min(1.0, ratio))

    def _dynamic_binds(self):
        state = self.state
        hotkeys = state.get("hotkeys") or {}
        x = CONTENT_X
        cx = RIGHT_X
        for index, (action, title, default) in enumerate(self.BINDS_LEFT):
            self._bind_row(x + 18, 176 + index * 56, CARD_W - 36, action,
                           hotkeys.get(action, default))
        for index, (action, title, default) in enumerate(self.BINDS_RIGHT):
            self._bind_row(cx + 18, 176 + index * 56, RIGHT_W - 36, action,
                           hotkeys.get(action, default))

        # статус записи
        if self.capturing:
            banner_w, banner_h = 300, 44
            bx = CONTENT_X + 916 - 18 - banner_w
            by = 552
            self._ctrl(("capturebanner", banner_w, banner_h),
                       lambda: _rounded(banner_w, banner_h, 12,
                                        top=(74, 34, 68),
                                        bottom=(46, 20, 44),
                                        outline=(240, 140, 220, 210)),
                       bx, by)
            dot = self._dot(bx + 18, by + 18, PINK, 9)
            self.pulses.append({"spr": dot, "base": 190, "amp": 65,
                                "speed": 5.5, "phase": 0.0})
            self._label("Нажмите клавишу…  Esc — отмена",
                        bx + 34, by + 11, 10.5, (255, 226, 250), "semibold")
        else:
            self._label("Кликните по клавише справа, затем нажмите новую",
                        CONTENT_X + 916 - 18, 564, 10,
                        (152, 140, 176), "semibold", align="right")

    def _bind_row(self, x, y, w, action, value):
        pill_w, pill_h = 96, 32
        px = x + w - 14 - pill_w
        py = y + 6
        capturing = self.capturing == action
        key = key_label(value)
        if not value:
            key = "—"
        text = "…" if capturing else key
        self._ctrl(("bindpill", pill_w, pill_h, capturing),
                   lambda: _rounded(pill_w, pill_h, 10,
                                    top=(64, 40, 92) if capturing
                                    else (40, 31, 58),
                                    bottom=(44, 28, 68) if capturing
                                    else (28, 21, 44),
                                    outline=(232, 150, 255, 190) if capturing
                                    else (86, 64, 124, 140)),
                   px, py)
        self._label_c(text, px + pill_w / 2, py + pill_h / 2, 11,
                      WHITE if capturing else (226, 210, 250), "semibold")
        self._hit(px, py, pill_w, pill_h, "bind", {"key": action},
                  radius=10, color=PINK if capturing else ACCENT,
                  hover=46 if capturing else 28, press=64,
                  pulse=capturing)

    # ----------------------------------------------------------- превью
    def _place_preview(self):
        box = getattr(self, "preview_box", None)
        if box is None or self.page != "map":
            self.preview_sprite = None
            return
        self.preview_sprite = getattr(self, "_preview_sprite_raw", None)
        if self.preview_sprite is None:
            return
        x, top, w, h = box
        sprite = self.preview_sprite
        sprite.x = int(round(x + (w - sprite.image.width) / 2))
        sprite.y = int(round(H - top - h + (h - sprite.image.height) / 2))

    def _load_preview(self, force=False):
        try:
            if not os.path.isfile(self.preview_path):
                self._preview_present = False
                self._preview_sprite_raw = None
                self.preview_sprite = None
                return
            self._preview_present = True
            mtime = os.path.getmtime(self.preview_path)
            box = getattr(self, "preview_box", None)
            if box is None:
                box = (PREVIEW_X + 18, 150, PREVIEW_W - 36, 300)
            key = (mtime, box[2], box[3])
            if not force and self.preview_key == key:
                return
            self.preview_key = key
            image = Image.open(self.preview_path).convert("RGB")
            bw, bh = box[2], box[3]
            scale = min(bw / image.width, bh / image.height)
            tw = max(8, int(round(image.width * scale)))
            th = max(8, int(round(image.height * scale)))
            image = image.resize((tw, th), Image.LANCZOS).convert("RGBA")
            mask = Image.new("L", (tw, th), 0)
            ImageDraw.Draw(mask).rounded_rectangle(
                [0, 0, tw - 1, th - 1], radius=10, fill=255)
            image.putalpha(mask)
            border = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
            ImageDraw.Draw(border).rounded_rectangle(
                [0, 0, tw - 1, th - 1], radius=10,
                outline=(120, 92, 160, 120), width=1)
            image = Image.alpha_composite(image, border)
            texture = _texture(image)
            sprite = getattr(self, "_preview_sprite_raw", None)
            if sprite is None:
                sprite = pyglet.sprite.Sprite(texture)
                self._preview_sprite_raw = sprite
            else:
                sprite.image = texture
            sprite.opacity = 255
            box = (PREVIEW_X + 18, 150, PREVIEW_W - 36, 300)
            self.preview_box = box
            self._place_preview()
            self.preview_box = None
        except Exception:
            pass

    # ------------------------------------------------------------ анимация
    def _update(self, dt: float) -> None:
        self.clock_t += dt
        now = time.time()
        if now - self.topmost_at > 1.0:
            self.topmost_at = now
            self._topmost()
        if now - self.started > 4:
            try:
                fresh = os.path.getmtime(self.state_path)
            except Exception:
                fresh = 0.0
            if now - fresh > 4:
                self.close()
                return
        if now - self.command_at > 0.1:
            self.command_at = now
            self._sync_state()
        if now - self.last_preview > 0.2:
            self.last_preview = now
            if self._preview_present:
                self._load_preview()

        # поднимаем готовые фоновые слои страниц (дешёвая операция)
        self._drain_warm()

        # ручной GC на простое, чтобы не ловить паузы на клике/переключении
        if (now - self._gc_at > 4.0 and self.fade >= 1.0
                and not self.pressed and not self.dragging):
            self._gc_at = now
            try:
                gc.collect()
            except Exception:
                pass

        if self.fade < 1.0:
            self.fade = min(1.0, self.fade + dt * 5.0)
            for sprite in self.ctrl + self.texts:
                sprite.opacity = int(
                    self._alpha.get(id(sprite), 255) * self.fade)
            if self.preview_sprite is not None:
                self.preview_sprite.opacity = int(255 * self.fade)

        if self.base_prev is not None:
            self.base_t = min(1.0, self.base_t + dt * 7.5)
            ease = self.base_t * self.base_t * (3 - 2 * self.base_t)
            self.base_sprite.opacity = int(255 * ease)
            if self.base_t >= 1.0:
                self.base_prev = None

        for info in self.overlays.values():
            if info["pulse"]:
                target = info["hover"] * (0.55 + 0.45 * math.sin(
                    self.clock_t * 6.0))
            elif self.pressed and info is self.overlays.get(self.pressed):
                target = info["press"]
            elif self.hovered and info is self.overlays.get(self.hovered):
                target = info["hover"]
            else:
                target = 0.0
            info["alpha"] += (target - info["alpha"]) * min(1.0, dt * 18.0)
            info["spr"].opacity = int(max(0, min(255, info["alpha"])))

        for anim in self.toggle_anims:
            anim["pos"] += (anim["target"] - anim["pos"]) * min(1.0,
                                                               dt * 14.0)
            anim["spr"].x = int(round(anim["x0"] + (anim["x1"] - anim["x0"])
                                      * anim["pos"]))

        for pulse in self.pulses:
            value = pulse["base"] + pulse["amp"] * (
                0.5 + 0.5 * math.sin(self.clock_t * pulse["speed"]
                                     + pulse["phase"]))
            pulse["spr"].opacity = int(max(0, min(255, value)))

        for index, (sprite, cx, cy, size) in enumerate(self._ambient):
            angle = self.clock_t * 0.14 + index * 2.1
            sprite.x = cx - size / 2 + math.cos(angle) * 46
            sprite.y = H - cy - size / 2 + math.sin(angle * 0.8) * 34

    # -------------------------------------------------------------- отрисовка
    def on_draw(self) -> None:
        self.window.clear()
        if self.base_prev is not None:
            self.base_prev.draw()
        if self.base_sprite is not None:
            self.base_sprite.draw()
        gl = pyglet.gl
        gl.glEnable(gl.GL_BLEND)
        gl.glBlendFunc(gl.GL_SRC_ALPHA, gl.GL_ONE)
        for sprite, _cx, _cy, _size in self._ambient:
            sprite.draw()
        gl.glBlendFunc(gl.GL_SRC_ALPHA, gl.GL_ONE_MINUS_SRC_ALPHA)
        for sprite in self.ctrl:
            sprite.draw()
        for info in self.overlays.values():
            if info["alpha"] > 0.6:
                info["spr"].draw()
        for sprite in self.texts:
            sprite.draw()

    # --------------------------------------------------------------- ввод
    def _hit_at(self, x, y):
        for entry in reversed(self.widgets):
            if (entry["x"] <= x <= entry["x"] + entry["w"]
                    and H - entry["y"] - entry["h"] <= y
                    <= H - entry["y"]):
                return entry
        return None

    def _update_hover(self) -> None:
        entry = self._hit_at(*self.mouse)
        self.hovered = entry["id"] if entry else None
        try:
            self.window.set_mouse_cursor(self._hand_cursor if entry else None)
        except Exception:
            pass

    def on_mouse_motion(self, x, y, dx, dy) -> None:
        self.mouse = (x, y)
        self._update_hover()

    def on_mouse_leave(self, x, y) -> None:
        self.hovered = None
        try:
            self.window.set_mouse_cursor(None)
        except Exception:
            pass

    def on_mouse_enter(self, x, y) -> None:
        self.mouse = (x, y)
        self._update_hover()

    def on_mouse_press(self, x, y, button, modifiers) -> None:
        self.mouse = (x, y)
        if button != mouse_mod.LEFT:
            return
        entry = self._hit_at(x, y)
        if entry is None:
            self.drag_offset = (x, y)
            return
        self.pressed = entry["id"]
        if entry["action"] == "slider":
            self.dragging = entry
            self._slider_drag(x)
        else:
            # действуем сразу по нажатию: клик не теряется, если release
            # пришёл с задержкой/потерялся при активации окна
            self.pressed = None
            self._activate(entry)

    def on_mouse_release(self, x, y, button, modifiers) -> None:
        if button != mouse_mod.LEFT:
            return
        self.mouse = (x, y)
        if self.drag_offset is not None:
            self.drag_offset = None
            self.pressed = None
            return
        if self.dragging is not None:
            self.dragging = None
            self.pressed = None
            self._update_hover()
            return
        self.pressed = None
        self._update_hover()

    def on_mouse_drag(self, x, y, dx, dy, buttons, modifiers) -> None:
        if self.drag_offset is not None:
            wx, wy = self.window.get_location()
            self.window.set_location(wx + dx, wy + dy)
            return
        if self.dragging is not None:
            self._slider_drag(x)

    def on_mouse_scroll(self, x, y, scroll_x, scroll_y) -> None:
        return

    # -------------------------------------------------------- команды
    def _activate(self, entry) -> None:
        action = entry["action"]
        payload = entry["data"] or {}
        state = self.state
        previous_key = self._base_key()

        if action == "page":
            self._switch_page(payload.get("page", "map"))
            return
        if action == "close_launcher":
            self.close()
            return
        if action == "quit_launcher":
            self._send("quit")
            self.close()
            return
        if action == "bind":
            self.capturing = payload.get("key")
            self._refresh(keep_fade=True)
            return
        if action == "toggle_map":
            self._send("toggle_map")
            state["map_started"] = not _bool(state.get("map_started"))
            state["map_status"] = (
                "Карта показана" if state["map_started"]
                else "Карта выключена")
        elif action == "edit":
            self._send("edit")
            state["edit_mode"] = not _bool(state.get("edit_mode"))
        elif action == "login":
            self._send("login")
        elif action == "set_game_only":
            value = not _bool(state.get("game_only"))
            self._send("set_game_only", value=value)
            state["game_only"] = value
        elif action == "set_show_stats":
            value = not _bool(state.get("show_stats"))
            self._send("set_show_stats", value=value)
            state["show_stats"] = value
        elif action == "set_style":
            value = "numbers" if str(state.get("style")) != "numbers" \
                else "bars"
            self._send("set_style", value=value)
            state["style"] = value
        elif action == "set_position":
            value = "panel" if str(state.get("position")) != "panel" \
                else "caption"
            self._send("set_position", value=value)
            state["position"] = value
        elif action == "set_stat":
            key = payload.get("key")
            stats = dict(state.get("stats") or {})
            stats[key] = not _bool(stats.get(key))
            self._send("set_stat", key=key, value=stats[key])
            state["stats"] = stats
        elif action == "set_hud_enabled":
            hud = dict(state.get("hud") or {})
            value = not _bool(hud.get("enabled"))
            self._send("set_hud_enabled", value=value)
            hud["enabled"] = value
            state["hud"] = hud
        elif action == "set_hud_stat":
            key = payload.get("key")
            hud = dict(state.get("hud") or {})
            stats = dict(hud.get("stats") or {})
            stats[key] = not _bool(stats.get(key))
            self._send("set_hud_stat", key=key, value=stats[key])
            hud["stats"] = stats
            state["hud"] = hud
        elif action == "set_hud_style":
            hud = dict(state.get("hud") or {})
            current = str(hud.get("style") or "panel")
            value = "clean" if current != "clean" else "panel"
            self._send("set_hud_style", value=value)
            hud["style"] = value
            state["hud"] = hud
        else:
            return

        self._after_state_change(previous_key)

    def _after_state_change(self, previous_key=None) -> None:
        self._ensure_base()
        self._refresh(keep_fade=True)

    def _slider_drag(self, mouse_x: int) -> None:
        entry = self.dragging
        if entry is None:
            return
        data = entry["data"]
        x0 = float(data["x"])
        width = max(1.0, float(data["w"]))
        lo = float(data["min"])
        hi = float(data["max"])
        step = float(data.get("step") or 0)
        ratio = max(0.0, min(1.0, (mouse_x - x0) / width))
        value = lo + (hi - lo) * ratio
        if step:
            value = round(value / step) * step
        value = max(lo, min(hi, value))
        info = self.sliders.get(data["rid"])
        if info is None:
            return
        if abs(value - info["value"]) < 1e-6:
            return
        self._apply_slider(data["rid"], value)
        self._local[data["rid"]] = (value, time.time() + 0.7)
        cast = data.get("cast") or float
        try:
            self._send(data["cmd"], value=cast(value))
        except Exception:
            pass

    def on_key_press(self, symbol, modifiers) -> None:
        if self.capturing:
            name = pyglet.window.key.symbol_string(symbol).upper()
            if name == "ESCAPE":
                self._send("set_hotkey", key=self.capturing, name="")
                self.state.setdefault("hotkeys", {})[self.capturing] = ""
            elif name in ("F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8",
                          "F9", "F10", "F11", "F12") or (
                    len(name) == 1 and "A" <= name <= "Z"):
                self._send("set_hotkey", key=self.capturing, name=name)
                self.state.setdefault("hotkeys", {})[self.capturing] = name
            elif name in VK_NAMES:
                code = VK_NAMES[name]
                value = f"VK:{code}"
                self._send("set_hotkey", key=self.capturing, name=value)
                self.state.setdefault("hotkeys", {})[self.capturing] = value
            self.capturing = None
            self._refresh(keep_fade=True)
            return
        if symbol == pyglet.window.key.ESCAPE:
            self.close()

    def close(self) -> None:
        try:
            self.window.close()
        except Exception:
            pass


# =====================================================================
def run(state_path: str, cmd_path: str, preview_path: str) -> None:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    Launcher(state_path, cmd_path, preview_path)
    pyglet.app.run()


def main(argv) -> int:
    if len(argv) < 4:
        return 2
    run(argv[1], argv[2], argv[3])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
