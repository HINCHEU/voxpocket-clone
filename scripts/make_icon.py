import numpy as np, zlib, struct, sys

def render(size, ss=4):
    S = size * ss
    y, x = np.mgrid[0:S, 0:S].astype(np.float32) / S * 64  # logo is designed on a 64x64 grid
    # rounded square r=16 -> sdf
    def rbox(px, py, x0, y0, w, h, r):
        cx, cy = x0 + w / 2, y0 + h / 2
        qx = np.abs(px - cx) - (w / 2 - r)
        qy = np.abs(py - cy) - (h / 2 - r)
        return np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) + np.minimum(np.maximum(qx, qy), 0) - r
    tile = rbox(x, y, 0, 0, 64, 64, 16) <= 0
    t = (x + y) / 128.0
    c1, c2 = np.array([0x5b, 0x7c, 0xff]), np.array([0xa3, 0x5c, 0xff])
    rgb = c1[None, None] * (1 - t[..., None]) + c2[None, None] * t[..., None]
    bars = [(13, 26, 12), (22, 18, 28), (31, 12, 40), (40, 20, 24), (49, 27, 10)]
    white = np.zeros_like(tile)
    for bx, by, bh in bars:
        white |= rbox(x, y, bx, by, 5, bh, 2.5) <= 0
    rgb = np.where(white[..., None], 255, rgb)
    a = tile.astype(np.float32) * 255
    img = np.dstack([rgb, a]).reshape(size, ss, size, ss, 4).mean(axis=(1, 3))
    return img.clip(0, 255).astype(np.uint8)

def png(img):
    h, w, _ = img.shape
    raw = b"".join(b"\x00" + img[r].tobytes() for r in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")

out = sys.argv[1]
sizes = [16, 24, 32, 48, 64, 128, 256]
pngs = [png(render(s)) for s in sizes]
open(out + "/icon.png", "wb").write(pngs[-1])
# multi-size .ico with PNG entries
hdr = struct.pack("<HHH", 0, 1, len(sizes))
offset = 6 + 16 * len(sizes)
entries, data = b"", b""
for s, p in zip(sizes, pngs):
    entries += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(p), offset + len(data))
    data += p
open(out + "/icon.ico", "wb").write(hdr + entries + data)
print("icons written")
