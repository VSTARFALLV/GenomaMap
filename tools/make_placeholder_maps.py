# -*- coding: utf-8 -*-
"""Генерирует координатные основы карт в maps/ (PNG 2048×2048).

Это не география The Isle, а чистый лист с сеткой и линейкой — на него можно
сразу ставить метку по координатам. Реальную карту просто кладут в maps/
вместо файла с тем же именем.
"""

import os
import sys

from PIL import Image, ImageDraw, ImageFont

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "maps")
S = 2048

BG = (13, 19, 26)
BORDER = (31, 111, 122)
FRAME = (42, 61, 77)
GRID_MINOR = (23, 33, 44)
GRID_MAJOR = (34, 47, 61)
TEXT = (214, 226, 238)
DIM = (110, 126, 140)
ACCENT = (0, 229, 255)


def font(size, bold=True):
    name = "segoeuib.ttf" if bold else "segoeui.ttf"
    for path in (os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", name), name):
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default(size=size)


def make(name: str, title: str, subtitle: str) -> None:
    img = Image.new("RGB", (S, S), BG)

    # мягкое затемнение к краям
    radial = Image.radial_gradient("L").resize((S, S))
    mask = radial.point(lambda v: int(v * 0.45))
    img = Image.composite(Image.new("RGB", (S, S), (5, 8, 11)), img, mask)

    # лёгкий шум, чтобы лист не выглядел пластиковым
    noise = Image.effect_noise((S, S), 14).convert("RGB")
    img = Image.blend(img, noise, 0.03)

    d = ImageDraw.Draw(img, "RGBA")

    # сетка 10×10 ровно по краям картинки, чтобы совпадала с оверлеем
    step = S / 10
    for i in range(11):
        pos = step * i
        color = GRID_MAJOR if i % 5 == 0 else GRID_MINOR
        width = 3 if i % 5 == 0 else 1
        d.line([(pos, 0), (pos, S)], fill=color + (255,), width=width)
        d.line([(0, pos), (S, pos)], fill=color + (255,), width=width)

    # рамка
    d.rectangle((8, 8, S - 9, S - 9), outline=BORDER + (255,), width=3)
    d.rectangle((20, 20, S - 21, S - 21), outline=FRAME + (255,), width=1)

    # центральный крест
    cx = cy = S / 2
    d.line([(cx - 34, cy), (cx + 34, cy)], fill=ACCENT + (170,), width=2)
    d.line([(cx, cy - 34), (cx, cy + 34)], fill=ACCENT + (170,), width=2)
    d.ellipse([cx - 7, cy - 7, cx + 7, cy + 7], outline=ACCENT + (220,), width=2)

    # компас
    nx, ny = S - 120, 110
    d.line([(nx, ny + 46), (nx, ny - 10)], fill=TEXT + (230,), width=3)
    d.polygon([(nx, ny - 30), (nx - 14, ny - 4), (nx + 14, ny - 4)], fill=ACCENT + (235,))
    d.text((nx, ny + 58), "N", font=font(30), fill=TEXT, anchor="mm")

    # титульная плашка по центру снизу (не закрывает подписи строк/столбцов)
    px0, px1 = (S - 820) / 2, (S + 820) / 2
    py0, py1 = S - 164, S - 34
    d.rectangle((px0, py0, px1, py1), fill=(8, 12, 17, 220),
                outline=FRAME + (255,), width=1)
    d.text((px0 + 36, py0 + 22), title, font=font(46), fill=TEXT)
    d.text((px0 + 38, py0 + 82), subtitle, font=font(22, bold=False), fill=DIM)
    d.text((px1 - 36, py0 + 30), "координатная основа 10 × 10",
           font=font(22, bold=False), fill=DIM, anchor="rs")
    d.text((px1 - 36, py0 + 70), "1 клетка = 1/10 карты",
           font=font(22, bold=False), fill=DIM, anchor="rs")
    d.text((S - 44, S - 44), "замените на реальную карту",
           font=font(22, bold=False), fill=(120, 134, 148), anchor="rs")

    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"{name}.png")
    img.save(path, optimize=True)
    print("saved", path, img.size)


if __name__ == "__main__":
    # gateway.png здесь не генерируется: вместо заглушки лежит настоящая карта
    make("spire", "SPIRE", "The Isle: Evrima · карта 2")
    make("isla_spero", "ISLA SPERO", "The Isle: Evrima · карта 3")
    sys.exit(0)
