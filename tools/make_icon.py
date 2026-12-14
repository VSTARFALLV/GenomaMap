from PIL import Image, ImageDraw, ImageFilter

S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# фон
d.rounded_rectangle([16, 16, S - 16, S - 16], radius=190,
                    fill=(10, 6, 18, 255),
                    outline=(168, 85, 247, 255), width=14)
# внутренняя неоновая рамка
d.rounded_rectangle([34, 34, S - 34, S - 34], radius=172,
                    outline=(232, 121, 249, 90), width=4)
# кольца
d.ellipse([170, 170, S - 170, S - 170], outline=(168, 85, 247, 210),
          width=10)
d.ellipse([222, 222, S - 222, S - 222], outline=(232, 121, 249, 120),
          width=4)

cx = cy = S // 2
outer = [
    (cx, cy - 300), (cx + 62, cy - 62), (cx + 300, cy),
    (cx + 62, cy + 62), (cx, cy + 300), (cx - 62, cy + 62),
    (cx - 300, cy), (cx - 62, cy - 62),
]
inner = [
    (cx, cy - 120), (cx + 26, cy - 26), (cx + 120, cy),
    (cx + 26, cy + 26), (cx, cy + 120), (cx - 26, cy + 26),
    (cx - 120, cy), (cx - 26, cy - 26),
]

# звёздный градиент фиолет -> розовый
star_mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(star_mask).polygon(outer, fill=255)
gradient = Image.new("RGB", (S, S))
gd = ImageDraw.Draw(gradient)
for y in range(S):
    t = y / (S - 1)
    color = (
        int(168 + (232 - 168) * t),
        int(85 + (121 - 85) * t),
        int(247 + (249 - 247) * t),
    )
    gd.line([(0, y), (S, y)], fill=color)
img.paste(gradient, (0, 0), star_mask)

# тёмная сердцевина
d.polygon(inner, fill=(10, 6, 18, 255))
# центральная точка
d.ellipse([cx - 44, cy - 44, cx + 44, cy + 44], fill=(232, 121, 249, 255),
          outline=(255, 255, 255, 255), width=6)

# свечение вокруг звезды
glow = img.filter(ImageFilter.GaussianBlur(18))
img = Image.alpha_composite(glow, img)

img.save(r"C:\Users\negrila\Documents\deepseek-harness\default-workspace\isle-minimap\icon.png")
img.convert("RGBA").save(
    r"C:\Users\negrila\Documents\deepseek-harness\default-workspace\isle-minimap\icon.ico",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128),
           (256, 256)])
print("icon saved")
