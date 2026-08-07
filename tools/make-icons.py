#!/usr/bin/env python3
"""
Генерує повний набір іконок PWA з вихідного логотипа.

Навіщо окремий скрипт, а не разова ручна робота: логотип колись зміниться,
і тоді достатньо буде покласти новий файл і перезапустити це.

  python3 tools/make-icons.py [шлях-до-логотипа]

Створює public/icons/*.png і public/favicon.ico.
"""

import os
import sys
from PIL import Image, ImageDraw, ImageFilter

# Логотип насичений градієнтами й тінями, тому як повнокольоровий PNG
# він важить сотні кілобайт. На розмірі іконки 256 кольорів із
# дизерингом візуально не відрізнити, а файл стискається в рази.
QUANTIZE_FROM = 128


def shrink(img):
    """Повертає варіант із палітрою, якщо це дасть відчутну економію."""
    if img.size[0] < QUANTIZE_FROM:
        return img
    return img.quantize(colors=256, method=Image.MEDIANCUT, dither=Image.FLOYDSTEINBERG)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'public', 'icons')
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'assets', 'logo.jpg')

# Звичайні іконки: контент займає весь кадр.
PLAIN_SIZES = [48, 72, 96, 128, 144, 152, 192, 256, 384, 512]
# Apple не застосовує маску, але й не любить прозорість — окремий розмір.
APPLE_SIZE = 180
# Maskable: система може обрізати іконку колом або "squircle", і безпечною
# вважається лише центральна зона ~80%. Тому контент стискаємо, а поля
# заливаємо тлом логотипа — інакше Android відріже кути дошки.
MASKABLE_SIZES = [192, 512]
MASKABLE_SAFE = 0.78


def bg_color(img):
    """Колір тла беремо з кутів — так підкладка зіллється з логотипом."""
    w, h = img.size
    pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
    px = [img.getpixel(p) for p in pts]
    return tuple(sum(c[i] for c in px) // len(px) for i in range(3))


def load_source():
    if not os.path.exists(SRC):
        sys.exit(f'Не знайдено вихідний логотип: {SRC}')
    img = Image.open(SRC).convert('RGB')
    # Логотип квадратний, але про всяк випадок обрізаємо по центру.
    w, h = img.size
    if w != h:
        side = min(w, h)
        img = img.crop(((w - side) // 2, (h - side) // 2,
                        (w - side) // 2 + side, (h - side) // 2 + side))
    return img


def rounded(img, radius_ratio=0.0):
    """М'які кути для favicon; для PWA система робить це сама."""
    if radius_ratio <= 0:
        return img.convert('RGBA')
    size = img.size[0]
    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [(0, 0), (size - 1, size - 1)], radius=int(size * radius_ratio), fill=255)
    out = img.convert('RGBA')
    out.putalpha(mask)
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    src = load_source()
    bg = bg_color(src)
    print(f'Джерело: {SRC} · {src.size[0]}×{src.size[1]} · тло {bg}')

    made = []
    for size in PLAIN_SIZES:
        img = shrink(src.resize((size, size), Image.LANCZOS))
        path = os.path.join(OUT, f'icon-{size}.png')
        img.save(path, 'PNG', optimize=True)
        made.append((f'icon-{size}.png', os.path.getsize(path)))

    for size in MASKABLE_SIZES:
        canvas = Image.new('RGB', (size, size), bg)
        inner = int(size * MASKABLE_SAFE)
        canvas.paste(src.resize((inner, inner), Image.LANCZOS),
                     ((size - inner) // 2, (size - inner) // 2))
        path = os.path.join(OUT, f'maskable-{size}.png')
        shrink(canvas).save(path, 'PNG', optimize=True)
        made.append((f'maskable-{size}.png', os.path.getsize(path)))

    apple = Image.new('RGB', (APPLE_SIZE, APPLE_SIZE), bg)
    apple.paste(src.resize((APPLE_SIZE, APPLE_SIZE), Image.LANCZOS), (0, 0))
    shrink(apple).save(os.path.join(OUT, 'apple-touch-icon.png'), 'PNG', optimize=True)
    made.append(('apple-touch-icon.png', os.path.getsize(os.path.join(OUT, 'apple-touch-icon.png'))))

    # favicon.ico з кількома розмірами всередині — Windows і старі браузери
    # беруть із нього потрібний самі.
    ico = rounded(src.resize((256, 256), Image.LANCZOS), 0.18)
    ico.save(os.path.join(ROOT, 'public', 'favicon.ico'), 'ICO',
             sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    made.append(('../favicon.ico', os.path.getsize(os.path.join(ROOT, 'public', 'favicon.ico'))))

    # Широке зображення для сторінок «поділитися» і сплеш-скрінів.
    og_w, og_h = 1200, 630
    og = Image.new('RGB', (og_w, og_h), bg)
    glow = src.resize((og_h * 2, og_h * 2), Image.LANCZOS).filter(ImageFilter.GaussianBlur(60))
    og.paste(glow.crop(((glow.size[0] - og_w) // 2, (glow.size[1] - og_h) // 2,
                        (glow.size[0] - og_w) // 2 + og_w, (glow.size[1] - og_h) // 2 + og_h)), (0, 0))
    logo = src.resize((int(og_h * 0.82), int(og_h * 0.82)), Image.LANCZOS)
    og.paste(logo, ((og_w - logo.size[0]) // 2, (og_h - logo.size[1]) // 2))
    shrink(og).save(os.path.join(OUT, 'og-image.png'), 'PNG', optimize=True)
    made.append(('og-image.png', os.path.getsize(os.path.join(OUT, 'og-image.png'))))

    total = sum(s for _, s in made)
    for name, size in made:
        print(f'  {name:26} {size / 1024:7.1f} КБ')
    print(f'Разом: {len(made)} файлів, {total / 1024:.0f} КБ')
    print(f'Колір теми: #{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}')


if __name__ == '__main__':
    main()
