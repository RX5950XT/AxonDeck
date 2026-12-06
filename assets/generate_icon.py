"""
AxonDeck Icon Generator
來源：assets/logo.png（透明底 AD 標誌，1024×1024）
輸出：assets/ 與 build/ 的 icon.ico（16～256）＋ icon.icns（macOS 16～1024）＋ icon.png ＋ icon_<size>.png
"""
import io
import os
import struct

from PIL import Image

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
BUILD_DIR = os.path.join(SCRIPT_DIR, '..', 'build')
SIZES = [16, 32, 48, 64, 128, 256]
# macOS Apple ICNS PNG 圖塊對照（含 Retina @2x）
ICNS_TYPES = [
    (b'icp4', 16),
    (b'icp5', 32),
    (b'icp6', 64),
    (b'ic07', 128),
    (b'ic08', 256),
    (b'ic09', 512),
    (b'ic10', 1024),
    (b'ic11', 32),
    (b'ic12', 64),
    (b'ic13', 256),
    (b'ic14', 512),
]


def write_icns(logo: Image.Image, dest: str) -> None:
    cache = {}
    chunks = []
    for ostype, size in ICNS_TYPES:
        if size not in cache:
            buf = io.BytesIO()
            img = logo if (logo.width == size and logo.height == size) else logo.resize((size, size), Image.LANCZOS)
            img.save(buf, format='PNG', optimize=True)
            cache[size] = buf.getvalue()
        payload = cache[size]
        chunks.append(ostype + struct.pack('>I', 8 + len(payload)) + payload)
    body = b''.join(chunks)
    with open(dest, 'wb') as f:
        f.write(b'icns' + struct.pack('>I', 8 + len(body)) + body)


def main():
    logo = Image.open(os.path.join(SCRIPT_DIR, 'logo.png')).convert('RGBA')
    for out_dir in (SCRIPT_DIR, BUILD_DIR):
        frames = [logo.resize((size, size), Image.LANCZOS) for size in SIZES]
        for size, frame in zip(SIZES, frames):
            frame.save(os.path.join(out_dir, f'icon_{size}.png'), optimize=True)
        frames[-1].save(os.path.join(out_dir, 'icon.png'), optimize=True)
        frames[-1].save(os.path.join(out_dir, 'icon.ico'), sizes=[(s, s) for s in SIZES], append_images=frames[:-1])
        write_icns(logo, os.path.join(out_dir, 'icon.icns'))
    print('icons written (ico + png + icns)')


if __name__ == '__main__':
    main()
