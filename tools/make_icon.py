from PIL import Image, ImageDraw

S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# фон-скруглённый квадрат
d.rounded_rectangle([8, 8, S - 8, S - 8], radius=96, fill=(11, 15, 20, 255),
                    outline=(226, 180, 79, 255), width=10)
# внутреннее кольцо
d.ellipse([96, 96, S - 96, S - 96], outline=(31, 111, 122, 255), width=8)
d.ellipse([126, 126, S - 126, S - 126], outline=(226, 180, 79, 160), width=3)

cx = cy = S // 2
# четырёхлучевая звезда-компас
star = [
    (cx, cy - 150), (cx + 34, cy - 34), (cx + 150, cy),
    (cx + 34, cy + 34), (cx, cy + 150), (cx - 34, cy + 34),
    (cx - 150, cy), (cx - 34, cy - 34),
]
d.polygon(star, fill=(226, 180, 79, 255))
inner = [
    (cx, cy - 64), (cx + 16, cy - 16), (cx + 64, cy),
    (cx + 16, cy + 16), (cx, cy + 64), (cx - 16, cy + 16),
    (cx - 64, cy), (cx - 16, cy - 16),
]
d.polygon(inner, fill=(11, 15, 20, 255))
d.ellipse([cx - 22, cy - 22, cx + 22, cy + 22], fill=(0, 229, 255, 255),
          outline=(255, 255, 255, 255), width=4)

img.save(r"C:\Users\negrila\Documents\deepseek-harness\default-workspace\isle-minimap\icon.png")
img.save(r"C:\Users\negrila\Documents\deepseek-harness\default-workspace\isle-minimap\icon.ico",
         sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("icon saved")
