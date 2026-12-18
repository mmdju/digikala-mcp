from PIL import Image, ImageDraw, ImageFont, ImageFilter
import os
import arabic_reshaper
from bidi.algorithm import get_display

def FA(s):
    return get_display(arabic_reshaper.reshape(s))

W, H = 1200, 630
BG = (16, 16, 20)
# Fonts are supplied by the caller (the repo ships Vazirmatn OFL files under
# assets/; point these at local font files to regenerate the card). Pass paths via env.
FA_FONT = os.environ.get("OG_FONT_FA", "assets/vazirmatn-500.woff2")
FA_FONT_BOLD = os.environ.get("OG_FONT_FA_BOLD", "assets/vazirmatn-700.woff2")
OUTFIT = os.environ.get("OG_FONT_TITLE", ".tmp-outfit800.ttf")

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img, "RGBA")

# soft top glow
glow = Image.new("L", (W, H), 0)
gd = ImageDraw.Draw(glow)
gd.ellipse([-300, -420, 1500, 420], fill=38)
glow = glow.filter(ImageFilter.GaussianBlur(60))
white = Image.new("RGB", (W, H), (60, 60, 72))
img.paste(Image.composite(white, img, glow))

# red glow bottom center (digikala red tint)
rg = Image.new("L", (W, H), 0)
rd = ImageDraw.Draw(rg)
rd.ellipse([300, 330, 900, 780], fill=30)
rg = rg.filter(ImageFilter.GaussianBlur(70))
red = Image.new("RGB", (W, H), (110, 12, 30))
img.paste(Image.composite(red, img, rg))

d = ImageDraw.Draw(img, "RGBA")

# dots grid, visible on dark, fading behind content
gap, r = 26, 2
for yy in range(gap // 2, H, gap):
    for xx in range(gap // 2, W, gap):
        dx = abs(xx - 600) / 520.0
        dy = abs(yy - 315) / 290.0
        fade = max(0.0, min(1.0, (dx + dy) / 2.0 - 0.12))
        a = int(16 + 34 * fade)
        d.ellipse([xx - r, yy - r, xx + r, yy + r], fill=(255, 255, 255, a))

def F(p, size):
    return ImageFont.truetype(p, size)

f_title = F(OUTFIT, 132)
f_fa = F(FA_FONT_BOLD, 44)
f_pill = F(FA_FONT, 30)

# title plain white
t = "Digikala MCP"
bb = d.textbbox((0, 0), t, font=f_title)
tw, th = bb[2] - bb[0], bb[3] - bb[1]
tx, ty = (W - tw) / 2, 128
d.text((tx, ty), t, font=f_title, fill=(245, 245, 247, 255))

# red underline accent (digikala red)
d.rounded_rectangle([545, 322, 655, 330], radius=4, fill=(239, 64, 86, 255))

# fa subtitle (Vazirmatn)
s = FA("پل بین دیجی‌کالا و دستیار هوشمند شما")
bb2 = d.textbbox((0, 0), s, font=f_fa)
d.text(((W - (bb2[2] - bb2[0])) / 2, 352), s, font=f_fa, fill=(245, 245, 247, 255))

s2 = FA("جست‌وجو، مقایسه و قیمت واقعی — بدون کلید و لاگین")
f_fa2 = F(FA_FONT, 32)
bb3 = d.textbbox((0, 0), s2, font=f_fa2)
d.text(((W - (bb3[2] - bb3[0])) / 2, 412), s2, font=f_fa2, fill=(160, 160, 168, 255))

# bottom glass pill
pill = FA("۱۹ ابزار · قیمت به تومان")
bb4 = d.textbbox((0, 0), pill, font=f_pill)
pw, ph = (bb4[2] - bb4[0]) + 64, (bb4[3] - bb4[1]) + 30
px, py = (W - pw) / 2, 496
d.rounded_rectangle([px, py, px + pw, py + ph], radius=ph // 2, fill=(40, 40, 48, 230), outline=(255, 255, 255, 40), width=2)
d.text((px + 32, py + 12), pill, font=f_pill, fill=(245, 245, 247, 255))

import sys
outdir = sys.argv[1] if len(sys.argv) > 1 else "."
outp = outdir.rstrip("/") + "/og-dk-dark.png"
img.save(outp, optimize=True)
print("saved", os.path.getsize(outp))
