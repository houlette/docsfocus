#!/usr/bin/env python3
"""Generate DocsFocus PNG icons. Requires no third-party libraries.

Produces solid-color circle icons with a white "F" letterform drawn
from pixel data. Run once from the project root:

    python3 create-icons.py
"""
import os, struct, zlib

os.makedirs('icons', exist_ok=True)

# Brand color: a deep teal-blue
BG  = (26, 93, 173)   # #1a5dad
FG  = (255, 255, 255) # white

def make_png(size: int) -> bytes:
    """Return raw PNG bytes for a circle icon of the given size."""
    cx = cy = size / 2
    r  = size / 2          # outer circle radius
    ri = r * 0.88          # inner clip (anti-alias edge)

    # Simple 1-px F letterform scaled to icon size
    # We define strokes as (x0,y0,x1,y1) in a 10×12 unit grid
    GRID_W, GRID_H = 10.0, 12.0
    strokes = [
        # vertical stem  x0  y0  x1  y1
        (2, 1,  2, 11),
        # top bar
        (2, 1,  8,  1),
        # middle bar
        (2, 5,  6,  5),
    ]

    def stroke_hit(px, py, thickness):
        # Returns true if pixel (px,py) is within `thickness` units of any stroke
        t2 = (thickness / 2) ** 2
        for x0, y0, x1, y1 in strokes:
            # Project point onto segment
            dx, dy = x1 - x0, y1 - y0
            if dx == 0 and dy == 0:
                d2 = (px - x0)**2 + (py - y0)**2
            else:
                t = max(0.0, min(1.0, ((px - x0)*dx + (py - y0)*dy) / (dx*dx + dy*dy)))
                nx, ny = x0 + t*dx, y0 + t*dy
                d2 = (px - nx)**2 + (py - ny)**2
            if d2 <= t2:
                return True
        return False

    rows = []
    for y in range(size):
        row = b''
        for x in range(size):
            # Normalised position within circle
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            dist = (dx*dx + dy*dy) ** 0.5

            if dist > r:
                row += bytes([0, 0, 0, 0])   # fully transparent outside circle
                continue

            # Map pixel into the F glyph grid
            # Glyph occupies 55%–80% of the diameter, centred
            glyph_scale = 0.65 * size / max(GRID_W, GRID_H)
            gx = (x + 0.5 - cx) / glyph_scale + GRID_W / 2
            gy = (y + 0.5 - cy) / glyph_scale + GRID_H / 2

            thickness = 1.4  # glyph-grid units
            on_f = stroke_hit(gx, gy, thickness)

            # Soft circle edge
            alpha = min(255, int(255 * (1 - max(0, dist - ri) / (r - ri + 0.001))))

            if on_f:
                row += bytes([FG[0], FG[1], FG[2], alpha])
            else:
                row += bytes([BG[0], BG[1], BG[2], alpha])

        rows.append(row)

    return _encode_png(size, size, rows, color_type=6)  # RGBA


def _encode_png(w, h, rows, color_type=6):
    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xffffffff
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', crc)

    sig  = b'\x89PNG\r\n\x1a\n'
    ihdr = chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, color_type, 0, 0, 0))
    raw  = b''.join(b'\x00' + row for row in rows)
    idat = chunk(b'IDAT', zlib.compress(raw, 9))
    iend = chunk(b'IEND', b'')
    return sig + ihdr + idat + iend


for size in (16, 32, 48, 128):
    path = f'icons/icon{size}.png'
    with open(path, 'wb') as f:
        f.write(make_png(size))
    print(f'  wrote {path}  ({size}×{size})')

print('Done.')
