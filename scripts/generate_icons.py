#!/usr/bin/env python3
"""Generate crisp hardware-inspired PWA icons for EVO Blues/Metal Amp."""

import math
import os
from PIL import Image, ImageDraw


def draw_amp_icon(size, maskable=False):
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (18, 20, 23, 255))
    draw = ImageDraw.Draw(img)

    # Subtle radial studio lighting background
    cx, cy = s // 2, s // 2
    for r in range(s, 0, -max(4, s // 48)):
        t = r / s
        c = int(16 + (1.0 - t) * 20)
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(c, c + 2, c + 5, 255))

    pad = int(s * (0.16 if maskable else 0.07))
    radius = int(s * (0.14 if maskable else 0.18))

    # Brushed gunmetal amp faceplate
    box = (pad, pad, s - pad, s - pad)
    draw.rounded_rectangle(box, radius=radius, fill=(28, 31, 36, 255), outline=(66, 72, 82, 255), width=max(2, s // 96))

    # Subtle metallic horizontal hairline texture inside faceplate
    inner_pad = pad + int(s * 0.03)
    for y in range(inner_pad, s - inner_pad, max(6, s // 80)):
        draw.line((inner_pad, y, s - inner_pad, y), fill=(36, 40, 46, 120), width=max(1, s // 256))

    # Top anodized strip
    strip_h = int((s - 2 * pad) * 0.17)
    strip_box = (pad + int(s * 0.04), pad + int(s * 0.04), s - pad - int(s * 0.04), pad + strip_h)
    draw.rounded_rectangle(strip_box, radius=max(4, s // 40), fill=(20, 22, 26, 255))

    # Dual channel jewel lights (Amber = Blues, Crimson = Metal)
    jy = (strip_box[1] + strip_box[3]) // 2
    jr = max(6, int(s * 0.026))
    jx1 = pad + int((s - 2 * pad) * 0.22)
    jx2 = s - pad - int((s - 2 * pad) * 0.22)

    # Warm amber glow
    draw.ellipse((jx1 - jr * 2, jy - jr * 2, jx1 + jr * 2, jy + jr * 2), fill=(235, 148, 42, 70))
    draw.ellipse((jx1 - jr, jy - jr, jx1 + jr, jy + jr), fill=(245, 166, 52, 255))
    draw.ellipse((jx1 - jr // 2, jy - jr // 2, jx1 + jr // 4, jy + jr // 4), fill=(255, 232, 185, 255))

    # Deep crimson glow
    draw.ellipse((jx2 - jr * 2, jy - jr * 2, jx2 + jr * 2, jy + jr * 2), fill=(224, 58, 52, 70))
    draw.ellipse((jx2 - jr, jy - jr, jx2 + jr, jy + jr), fill=(232, 64, 58, 255))
    draw.ellipse((jx2 - jr // 2, jy - jr // 2, jx2 + jr // 4, jy + jr // 4), fill=(255, 200, 195, 255))

    # Center rotary amp knob
    kcy = int(cy + s * 0.065)
    outer_r = int((s - 2 * pad) * 0.285)
    # Knob arc ticks (from 135 deg to 405 deg)
    tick_r_in = int(outer_r * 1.13)
    tick_r_out = int(outer_r * 1.24)
    for i in range(11):
        deg = 135 + i * 27
        rad = math.radians(deg)
        x1 = cx + math.cos(rad) * tick_r_in
        y1 = kcy + math.sin(rad) * tick_r_in
        x2 = cx + math.cos(rad) * tick_r_out
        y2 = kcy + math.sin(rad) * tick_r_out
        col = (242, 162, 54, 240) if i <= 7 else (228, 72, 62, 240)
        draw.line((x1, y1, x2, y2), fill=col, width=max(3, s // 72))

    # Knob drop shadow
    sh = max(4, s // 60)
    draw.ellipse((cx - outer_r, kcy - outer_r + sh, cx + outer_r, kcy + outer_r + sh), fill=(8, 10, 12, 190))

    # Machined aluminum outer bevel
    draw.ellipse((cx - outer_r, kcy - outer_r, cx + outer_r, kcy + outer_r), fill=(195, 202, 212, 255))
    inner_r = int(outer_r * 0.87)
    draw.ellipse((cx - inner_r, kcy - inner_r, cx + inner_r, kcy + inner_r), fill=(32, 35, 40, 255))
    cap_r = int(outer_r * 0.68)
    draw.ellipse((cx - cap_r, kcy - cap_r, cx + cap_r, kcy + cap_r), fill=(44, 48, 56, 255))

    # Machined pointer line pointing to ~2 o'clock (315 deg -> 7/10 drive)
    p_rad = math.radians(315)
    px1 = cx + math.cos(p_rad) * (cap_r * 0.22)
    py1 = kcy + math.sin(p_rad) * (cap_r * 0.22)
    px2 = cx + math.cos(p_rad) * (inner_r * 0.94)
    py2 = kcy + math.sin(p_rad) * (inner_r * 0.94)
    draw.line((px1, py1, px2, py2), fill=(246, 174, 62, 255), width=max(4, s // 42))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    icons_dir = os.path.join(root, "icons")
    os.makedirs(icons_dir, exist_ok=True)

    draw_amp_icon(192, maskable=False).save(os.path.join(icons_dir, "icon-192.png"))
    draw_amp_icon(512, maskable=False).save(os.path.join(icons_dir, "icon-512.png"))
    draw_amp_icon(512, maskable=True).save(os.path.join(icons_dir, "icon-maskable-512.png"))
    draw_amp_icon(180, maskable=False).save(os.path.join(icons_dir, "apple-touch-icon.png"))

    svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="3" y="3" width="58" height="58" rx="12" fill="#1c1f24" stroke="#424852" stroke-width="2"/>
  <rect x="8" y="8" width="48" height="10" rx="3" fill="#121417"/>
  <circle cx="18" cy="13" r="3" fill="#f5a634"/>
  <circle cx="46" cy="13" r="3" fill="#e8403a"/>
  <circle cx="32" cy="39" r="15" fill="#c3cad4"/>
  <circle cx="32" cy="39" r="12.5" fill="#202328"/>
  <circle cx="32" cy="39" r="9.5" fill="#2c3038"/>
  <line x1="34" y1="37" x2="41" y2="30" stroke="#f6ae3e" stroke-width="3" stroke-linecap="round"/>
</svg>
"""
    with open(os.path.join(icons_dir, "favicon.svg"), "w", encoding="utf-8") as f:
        f.write(svg)
    print("Generated PWA icons in", icons_dir)


if __name__ == "__main__":
    main()
