/**
 * КОНВЕРТЕР ФОТО У PIXEL ART.
 *
 * Дає адміністратору зробити з будь-якої фотографії контент для двох
 * режимів: силует-ціль для «Щоденного виклику» або кольорову картинку
 * для «Pixel Art Battle».
 *
 * ── ДВА РЕЖИМИ — ДВІ РІЗНІ ЗАДАЧІ ────────────────────────────────
 * Daily — це маска 0/1: гра кладе прямокутники всередину фігури, колір
 * там не існує як поняття. Battle — навпаки, індексована палітра.
 * Раніше обидва шляхи ділили один конвеєр, і кожен отримував не те,
 * що йому потрібно. Тепер спільна лише пікселізація, а далі шляхи
 * розходяться: пороги й морфологія для маски, квантизація для палітри.
 *
 * ── ЧОМУ КОНВЕРТАЦІЯ ТУТ, А НЕ ЧЕРЕЗ pixelartvillage.com ──────────
 * Сервіс, на який орієнтувалися, працює ПОВНІСТЮ в браузері: він не має
 * публічного API (перевірено — /api* віддає 404, палітри зберігаються
 * у localStorage користувача). Інтегрувати там нічого: викликати нічого,
 * а вивантажувати чужий фронтенд у себе було б і крихко, і неввічливо.
 *
 * Тому тут відтворено його конвеєр:
 *   1. зменшення НАЙБЛИЖЧИМ СУСІДОМ до ceil(сторона / розмір пікселя);
 *   2. яскравість → контраст → насиченість, саме в такому порядку;
 *   3. прив'язка до палітри за квадратом евклідової відстані в RGB;
 *   4. збільшення для показу — знову найближчим сусідом.
 *
 * ── ЧИМ ЦЕЙ КОНВЕЄР ВІДРІЗНЯЄТЬСЯ ────────────────────────────────
 * Там результат — картинка для людини. Тут — задача, яку люди будуть
 * розвʼязувати руками, і це змінює три речі:
 *   • ОБРІЗАННЯ ПОЛІВ. Полотно гри має рівно size² клітинок, тож кожен
 *     рядок однотонного поля — це вирізана деталь фігури (див. contentBox).
 *   • ДИЗЕРИНГ ВИМКНЕНИЙ. Його крапки в Battle — не «шум на зображенні»,
 *     а ручна робота для гравця (див. snapPalette).
 *   • НАДІЙНІСТЬ СИЛУЕТУ. Автопоріг завжди щось повертає; чи є там фігура,
 *     він не питає, тому питаємо ми (див. silhouetteQuality).
 *
 * ── ЩО ВІДПРАВЛЯЄТЬСЯ НА СЕРВЕР ──────────────────────────────────
 * Daily:  маска 0/1 і розмір поля.
 * Battle: масив індексів палітри та сама палітра.
 * Жодних зображень — тому й ліміт тіла запиту лишається маленьким.
 */

import { api, snack, toast, escapeHtml } from './app.js';

// ══════════════════════════════════════════════════════════════
// ГОТОВІ ПАЛІТРИ
// Класика pixel-art: обмежена палітра робить результат схожим на
// малюнок, а не на зменшену фотографію.
// ══════════════════════════════════════════════════════════════
const PALETTES = {
  auto: { name: 'З зображення (октодерево)', colors: null },
  pico8: {
    name: 'PICO-8 (16)',
    colors: ['#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f',
      '#c2c3c7', '#fff1e8', '#ff004d', '#ffa300', '#ffec27', '#00e436',
      '#29adff', '#83769c', '#ff77a8', '#ffccaa'],
  },
  gameboy: {
    name: 'Game Boy (4)',
    colors: ['#0f380f', '#306230', '#8bac0f', '#9bbc0f'],
  },
  sweetie16: {
    name: 'Sweetie 16',
    colors: ['#1a1c2c', '#5d275d', '#b13e53', '#ef7d57', '#ffcd75', '#a7f070',
      '#38b764', '#257179', '#29366f', '#3b5dc9', '#41a6f6', '#73eff7',
      '#f4f4f4', '#94b0c2', '#566c86', '#333c57'],
  },
  ploshcha: {
    name: 'Площа',
    colors: ['#0f0e17', '#e94560', '#00c2a8', '#7c5cbf', '#ffd700', '#34d399',
      '#fb923c', '#f0eeff', '#a8a4c8', '#2e2c45'],
  },
  cga: {
    name: 'CGA (16)',
    colors: ['#000000', '#0000aa', '#00aa00', '#00aaaa', '#aa0000', '#aa00aa',
      '#aa5500', '#aaaaaa', '#555555', '#5555ff', '#55ff55', '#55ffff',
      '#ff5555', '#ff55ff', '#ffff55', '#ffffff'],
  },
};

const EMPTY = -1;

/** Скільки кольорів витягуємо октодеревом, перш ніж зрізати до потрібної кількості. */
const OCTREE_TARGET = 64;

/** Стеля для читання джерела при усередненні: 24-мегапіксельне фото інакше вішає вкладку. */
const SOURCE_CAP = 2048;

/**
 * Стеля на саму сітку. За розміру пікселя 1 сітка дорівнює джерелу, і
 * кожен рух повзунка перемелював би десятки мегабайт заради 32×32 на
 * виході. Коли впираємось — піднімаємо крок і кажемо про це вголос.
 */
const MAX_GRID_PX = 3_000_000;

// ══════════════════════════════════════════════════════════════
// СТАН
// ══════════════════════════════════════════════════════════════
const P = {
  image: null,        // HTMLImageElement
  fileName: '',
  mode: 'daily',      // daily | battle
  targets: null,      // { upcoming, events } з сервера
  published: null,

  // Пікселізація — спільна частина конвеєра
  pixelSize: 10,      // сторона блока В ПІКСЕЛЯХ ДЖЕРЕЛА
  sampling: 'nearest', // nearest | average
  fit: 'cover',       // cover | contain — як сітка лягає на полотно гри
  autoCrop: true,     // зрізати однотонні поля перед підгоном
  brightness: 0,
  contrast: 0,
  saturation: 0,

  // Daily
  dateKey: null,
  size: 16,
  autoThreshold: true,
  threshold: 128,
  invert: false,      // ручне ПЕРЕВИЗНАЧЕННЯ автополярності, не абсолютне значення
  despeckle: true,
  largestOnly: false,

  // Battle
  eventId: null,
  palette: 'auto',
  colors: 20,
  dither: false,      // вимкнений навмисно — див. коментар над snapPalette
  bgRemove: 0,

  // Проміжні дані останнього прорахунку
  grid: null,         // { w, h, data } — сітка «як у pixelartvillage»
  crop: null,         // { x, y, w, h, trimmed } у координатах сітки, або null
  cells: null,        // Uint8ClampedArray RGBA, вже підігнана під полотно гри
  result: null,
};

// ══════════════════════════════════════════════════════════════
// КРОК 1 — ПІКСЕЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════

/**
 * Зменшення найближчим сусідом.
 *
 * Саме воно, а не усереднення по блоках, і є ключем до впізнаваного
 * результату. Усереднення високонтрастного логотипа дає в кожному блоці
 * сіру середину — літери й межі зникають, лишається каша. Найближчий
 * сусід бере конкретний піксель, тому контраст і форми переживають
 * зменшення. Фотографія від цього шумить — для неї є режим усереднення.
 */
function drawNearest(img, w, h) {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

/** Усереднення по блоках — альтернатива для фотографій, де шум гірший за мʼякість. */
function drawAverage(img, w, h) {
  const scale = Math.min(1, SOURCE_CAP / Math.max(img.width, img.height));
  const sw = Math.max(w, Math.round(img.width * scale));
  const sh = Math.max(h, Math.round(img.height * scale));

  const cv = document.createElement('canvas');
  cv.width = sw;
  cv.height = sh;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, sw, sh);
  const src = ctx.getImageData(0, 0, sw, sh).data;

  const out = new Uint8ClampedArray(w * h * 4);
  for (let gy = 0; gy < h; gy++) {
    const y0 = Math.floor((gy * sh) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * sh) / h));
    for (let gx = 0; gx < w; gx++) {
      const x0 = Math.floor((gx * sw) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * sw) / w));
      let r = 0, g = 0, b = 0, a = 0, wsum = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * sw + x) * 4;
          const av = src[i + 3];
          // Колір зважуємо альфою: інакше прозорі чорні пікселі по краю
          // вирізаного PNG затягують межу фігури в бруд.
          r += src[i] * av;
          g += src[i + 1] * av;
          b += src[i + 2] * av;
          a += av;
          wsum += av;
          n++;
        }
      }
      const o = (gy * w + gx) * 4;
      if (wsum) {
        out[o] = r / wsum;
        out[o + 1] = g / wsum;
        out[o + 2] = b / wsum;
      }
      out[o + 3] = n ? a / n : 0;
    }
  }
  return out;
}

/** Сітка блоків так, як її рахує pixelartvillage: ceil(сторона / розмір пікселя). */
function pixelGrid(img, pixelSize, sampling) {
  const want = Math.max(1, Math.round(pixelSize));
  const minStep = Math.ceil(Math.sqrt((img.width * img.height) / MAX_GRID_PX));
  const step = Math.max(want, minStep);
  const w = Math.max(1, Math.ceil(img.width / step));
  const h = Math.max(1, Math.ceil(img.height / step));
  const data = sampling === 'average' ? drawAverage(img, w, h) : drawNearest(img, w, h);
  return { w, h, data, step };
}

// ══════════════════════════════════════════════════════════════
// КРОК 2 — ЯСКРАВІСТЬ, КОНТРАСТ, НАСИЧЕНІСТЬ
// ══════════════════════════════════════════════════════════════

/**
 * Порядок кроків не косметичний: контраст після яскравості дає інший
 * результат, ніж навпаки, і саме цей порядок відтворює вихідний сервіс.
 *
 * Ваги яскравості для насиченості — Гласнерові (0.3086/0.6094/0.082),
 * а не телевізійні 0.299/0.587/0.114: у лінійному просторі саме вони
 * тримають яскравість незмінною під час підкрутки насиченості.
 *
 * Обрізання меж не робимо руками — Uint8ClampedArray зробить це сам
 * на записі, і робить це так само, як canvas у браузері.
 */
function applyAdjustments(data, { brightness, contrast, saturation }) {
  if (!brightness && !contrast && !saturation) return data;
  const bf = brightness / 100 + 1;
  const cf = contrast / 100 + 1;
  const co = 128 * (1 - cf);
  const sf = saturation / 100 + 1;

  for (let i = 0; i < data.length; i += 4) {
    let r = data[i] * bf;
    let g = data[i + 1] * bf;
    let b = data[i + 2] * bf;

    r = r * cf + co;
    g = g * cf + co;
    b = b * cf + co;

    if (sf !== 1) {
      const lum = 0.3086 * r + 0.6094 * g + 0.082 * b;
      r = sf * r + (1 - sf) * lum;
      g = sf * g + (1 - sf) * lum;
      b = sf * b + (1 - sf) * lum;
    }

    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
  return data;
}

// ══════════════════════════════════════════════════════════════
// КРОК 3 — ОБРІЗАННЯ ПОРОЖНІХ ПОЛІВ
// ══════════════════════════════════════════════════════════════

/**
 * Чим саме задана форма: прозорістю чи яскравістю.
 *
 * У PNG з вирізаним тлом форму задає альфа-канал, і будь-який поріг
 * по яскравості там або з'їсть темні частини фігури, або прихопить
 * світлий фон. Дивимось на сітку ДО підгонки: поля, які домальовує
 * режим «вписати повністю», прозорі й зіпсували б статистику.
 */
function alphaIsMeaningful(grid) {
  const d = grid.data;
  const n = d.length / 4;
  let translucent = 0;
  for (let i = 0; i < n; i++) if (d[i * 4 + 3] < 250) translucent++;
  return translucent / n > 0.05;
}

/** Рядок вважається непорожнім, коли змістом зайнято хоча б стільки його клітинок. */
const CROP_QUORUM = 0.02;

/** Мінімальна різниця з кольором рамки, щоб клітинка рахувалась змістом (квадрат відстані в RGB). */
const CROP_BASE_TOLERANCE = 22 * 22 * 3;

/** Нижче цієї частки кадру обрізанню не віримо — швидше помилка, ніж знахідка. */
const CROP_MIN_AREA = 0.04;

/**
 * Колір рамки й допуск до нього — за самими краями кадру.
 *
 * Припускати чорне не можна: логотип на білому полі обрізався б до нуля.
 * Тому колір беремо з того, що є — медіана по зовнішньому кільцю. Медіана,
 * а не середнє: якщо в кільце вже зазирає частина фігури, середнє поповзе
 * за нею, а медіана встоїть.
 *
 * Допуск теж не константа. JPEG залишає навколо контрастних країв дзвін
 * на десяток одиниць, і з жорстким допуском кожна така брижа рахувалася б
 * змістом, а обрізати не було б чого. Тому дивимось, наскільки кільце
 * шумить саме по собі, і ставимо межу вище його власного розкиду.
 */
function borderProfile(grid) {
  const { w, h, data } = grid;
  const ring = Math.max(1, Math.min(6, Math.round(Math.min(w, h) * 0.02)));
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const idx = [];

  const take = (x, y) => {
    const p = (y * w + x) * 4;
    hist[0][data[p]]++;
    hist[1][data[p + 1]]++;
    hist[2][data[p + 2]]++;
    idx.push(p);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < ring || x < ring || y >= h - ring || x >= w - ring) take(x, y);
    }
  }

  const median = (ch) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[ch][v];
      if (acc * 2 >= idx.length) return v;
    }
    return 0;
  };
  const mid = [median(0), median(1), median(2)];

  const spread = new Float64Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const p = idx[i];
    const dr = data[p] - mid[0];
    const dg = data[p + 1] - mid[1];
    const db = data[p + 2] - mid[2];
    spread[i] = dr * dr + dg * dg + db * db;
  }
  spread.sort();
  const p95 = spread[Math.min(spread.length - 1, Math.floor(spread.length * 0.95))] || 0;

  return { color: mid, tolerance: Math.max(CROP_BASE_TOLERANCE, p95 * 1.6) };
}

/**
 * Прямокутник зі змістом — усе, що не є однорідною рамкою.
 *
 * Без цього кроку «обрізати по центру» на квадратному джерелі не обрізає
 * нічого: side = min(w, h) на квадраті — тотожність. Логотип із темними
 * полями віддавав грі кадр, у якому третина клітинок гарантовано порожня;
 * на полі 16×16 фігурі лишалося одинадцять рядків із шістнадцяти. Це не
 * косметика — щоденний виклик має рівно size² клітинок, і кожен рядок,
 * витрачений на поле, це вирізана деталь фігури.
 *
 * Кворум замість «хоч одна клітинка»: поодинокий артефакт стиснення
 * у полі не повинен рятувати весь рядок від обрізання.
 */
function contentBox(grid) {
  const { w, h, data } = grid;
  const full = { x: 0, y: 0, w, h, trimmed: 0 };
  const rows = new Uint32Array(h);
  const cols = new Uint32Array(w);

  if (alphaIsMeaningful(grid)) {
    // Є альфа — питання закрите: зміст це те, що не прозоре.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] >= 128) { rows[y]++; cols[x]++; }
      }
    }
  } else {
    const { color, tolerance } = borderProfile(grid);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const dr = data[p] - color[0];
        const dg = data[p + 1] - color[1];
        const db = data[p + 2] - color[2];
        if (dr * dr + dg * dg + db * db > tolerance) { rows[y]++; cols[x]++; }
      }
    }
  }

  const span = (counts, need) => {
    let lo = 0;
    let hi = counts.length - 1;
    while (lo <= hi && counts[lo] < need) lo++;
    while (hi >= lo && counts[hi] < need) hi--;
    return [lo, hi];
  };
  const [y0, y1] = span(rows, Math.max(1, Math.round(w * CROP_QUORUM)));
  const [x0, x1] = span(cols, Math.max(1, Math.round(h * CROP_QUORUM)));
  if (y1 < y0 || x1 < x0) return full;

  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  // Однотонне джерело або невдало підібраний колір рамки дали б майже
  // порожній прямокутник. Краще не обрізати нічого, ніж обрізати все.
  if (bw * bh < w * h * CROP_MIN_AREA) return full;

  return { x: x0, y: y0, w: bw, h: bh, trimmed: 1 - (bw * bh) / (w * h) };
}

// ══════════════════════════════════════════════════════════════
// КРОК 4 — ПІДГІН СІТКИ ПІД ПОЛОТНО ГРИ
// ══════════════════════════════════════════════════════════════

/**
 * Який саме прямокутник сітки доїде до полотна.
 *
 * Одна функція на два боки: fitToCanvas читає з нього пікселі, а прев'ю
 * «Оригінал» затемнює все, що поза ним. Інакше адмін бачив би в першому
 * прев'ю одне, а в другому — інше, і не розумів би, звідки різниця.
 */
function sourceRect(grid, mode, crop) {
  const box = crop || { x: 0, y: 0, w: grid.w, h: grid.h };
  if (mode === 'contain') return { x: box.x, y: box.y, w: box.w, h: box.h };
  // Полотна гри квадратні — беремо центральний квадрат джерела.
  const side = Math.min(box.w, box.h);
  return {
    x: box.x + ((box.w - side) >> 1),
    y: box.y + ((box.h - side) >> 1),
    w: side,
    h: side,
  };
}

/**
 * Сітка з попереднього кроку майже ніколи не збігається з полотном:
 * подія диктує 24/32/48, доба — 12…24. Тому сітку ще раз перебираємо
 * найближчим сусідом. Це видно в інтерфейсі числами, а не ховається:
 * адмін має розуміти, що при сітці 126×126 на полотні 32×32 три чверті
 * блоків просто не існуватимуть.
 */
function fitToCanvas(grid, size, mode, crop) {
  const { w, data } = grid;
  const out = new Uint8ClampedArray(size * size * 4);
  const src = sourceRect(grid, mode, crop);

  let dx0 = 0, dy0 = 0, dw = size, dh = size;
  if (mode === 'contain') {
    const k = Math.min(size / src.w, size / src.h);
    dw = Math.max(1, Math.round(src.w * k));
    dh = Math.max(1, Math.round(src.h * k));
    dx0 = (size - dw) >> 1;
    dy0 = (size - dh) >> 1;
  }

  for (let y = 0; y < dh; y++) {
    const sy = src.y + Math.min(src.h - 1, Math.floor(((y + 0.5) * src.h) / dh));
    for (let x = 0; x < dw; x++) {
      const sx = src.x + Math.min(src.w - 1, Math.floor(((x + 0.5) * src.w) / dw));
      const si = (sy * w + sx) * 4;
      const di = ((dy0 + y) * size + (dx0 + x)) * 4;
      out[di] = data[si];
      out[di + 1] = data[si + 1];
      out[di + 2] = data[si + 2];
      out[di + 3] = data[si + 3];
    }
  }
  return out;
}

/**
 * За якого розміру пікселя сітка ляже на полотно один-в-один.
 * Частку кадру, що лишилась після обрізання, беремо з поточної сітки:
 * вона майже не залежить від кроку, тож перерахунок у пікселі джерела
 * виходить достатньо точним, щоб кнопка не промахувалась.
 */
function nativePixelSize(img, size, mode, grid, crop) {
  if (!img) return 10;
  const kx = grid && crop ? crop.w / grid.w : 1;
  const ky = grid && crop ? crop.h / grid.h : 1;
  const sw = img.width * kx;
  const sh = img.height * ky;
  const side = mode === 'contain' ? Math.max(sw, sh) : Math.min(sw, sh);
  return Math.max(1, Math.min(100, Math.round(side / size)));
}

// ══════════════════════════════════════════════════════════════
// КВАНТИЗАЦІЯ КОЛЬОРУ — ОКТОДЕРЕВО
// ══════════════════════════════════════════════════════════════

/**
 * Октодерево замість медіанного зрізу.
 *
 * Медіанний зріз ділить куб навпіл за кількістю пікселів, тож велика
 * однотонна пляма (небо, фон логотипа) з'їдає половину палітри й
 * розпадається на майже однакові відтінки. Октодерево натомість
 * склеює найдрібніші вузли знизу вгору: однотонна маса лишається
 * одним кольором, а бюджет палітри йде на деталі.
 *
 * Спершу зводимо до OCTREE_TARGET кольорів, далі беремо `limit`
 * найчастіших — так само, як робить вихідний сервіс.
 *
 * `darkCut` — та сама межа, що й у «прибрати темне тло»: викинуте тло
 * не має з'їдати місця в палітрі, інакше половина кольорів опише те,
 * чого в результаті взагалі не буде.
 */
function octreePalette(cells, limit, darkCut = 0) {
  const DEPTH = 7;
  const makeNode = () => ({ n: 0, r: 0, g: 0, b: 0, kids: null, leaf: false });
  const root = makeNode();
  const reducible = Array.from({ length: DEPTH }, () => []);
  let leaves = 0;

  const add = (r, g, b) => {
    let node = root;
    for (let level = 0; level < DEPTH && !node.leaf; level++) {
      const shift = 7 - level;
      const i = (((r >> shift) & 1) << 2) | (((g >> shift) & 1) << 1) | ((b >> shift) & 1);
      if (!node.kids) node.kids = new Array(8).fill(null);
      if (!node.kids[i]) {
        const kid = makeNode();
        node.kids[i] = kid;
        if (level + 1 === DEPTH) {
          kid.leaf = true;
          leaves++;
        } else {
          reducible[level + 1].push(kid);
        }
      }
      // Суми тримаємо на всьому шляху: тоді злиття вузла — це просто
      // «стати листком», без обходу піддерева.
      node.n++;
      node.r += r;
      node.g += g;
      node.b += b;
      node = node.kids[i];
    }
    node.n++;
    node.r += r;
    node.g += g;
    node.b += b;
  };

  for (let i = 0; i < cells.length; i += 4) {
    if (cells[i + 3] < 128) continue;
    if (darkCut > 0 && luma(cells[i], cells[i + 1], cells[i + 2]) < darkCut) continue;
    add(cells[i], cells[i + 1], cells[i + 2]);
  }

  // Зливаємо найглибші й найрідші вузли, доки листків не стане достатньо.
  while (leaves > OCTREE_TARGET) {
    let level = DEPTH - 1;
    while (level > 0 && !reducible[level].length) level--;
    if (!level) break;
    const bucket = reducible[level];
    let pick = 0;
    for (let i = 1; i < bucket.length; i++) if (bucket[i].n < bucket[pick].n) pick = i;
    const node = bucket.splice(pick, 1)[0];
    // Йдемо найглибшим рівнем першим, тож усі нащадки вже листки.
    const merged = (node.kids || []).filter(Boolean).length;
    node.kids = null;
    node.leaf = true;
    leaves -= Math.max(0, merged - 1);
  }

  const found = [];
  (function walk(node) {
    if (!node || !node.n) return;
    if (node.leaf || !node.kids) {
      found.push(node);
      return;
    }
    for (const kid of node.kids) walk(kid);
  })(root);

  found.sort((a, b) => b.n - a.n);
  const hex = [];
  for (const node of found) {
    const color = rgbToHex(node.r / node.n, node.g / node.n, node.b / node.n);
    if (!hex.includes(color)) hex.push(color);
    if (hex.length >= limit) break;
  }
  return hex.length ? hex : ['#000000'];
}

function rgbToHex(r, g, b) {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

function hexToRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/** Найближчий колір палітри за квадратом евклідової відстані в RGB. */
function nearestIndex(r, g, b, paletteRgb) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < paletteRgb.length; i++) {
    const p = paletteRgb[i];
    const dr = r - p[0];
    const dg = g - p[1];
    const db = b - p[2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * Прив'язка до палітри, за бажанням із дизерингом Флойда–Стейнберга.
 *
 * ── ЧОМУ ДИЗЕРИНГ ВИМКНЕНИЙ ЗА ЗАМОВЧУВАННЯМ ─────────────────────
 * Дизеринг розкидає похибку квантизації по сусідніх клітинках і тим
 * підробляє відтінки, яких у палітрі немає. Виправдано це рівно в
 * одному випадку: ФОТОГРАФІЯ З ПЛАВНИМИ ПЕРЕХОДАМИ (небо, шкіра,
 * розмитий фон) на маленькій палітрі — там без нього градієнт розпадеться
 * на видимі смуги. Саме тоді його й варто вмикати.
 *
 * На плоскій графіці — логотипі, іконці, готовому піксель-арті —
 * рятувати нічого: усередині рівної плями похибка нульова доти, доки
 * накопичена дифузія не перекине окрему клітинку в сусідній колір. Так
 * у білому полі з'являються поодинокі темно-червоні крапки, а в жовтому
 * зелені. У Battle кожна така крапка — це клітинка, яку живий гравець
 * мусить окремо знайти й зафарбувати окремим кольором: шум перетворюється
 * на роботу, а ціль на 32×32 стає нечитаною. Тому за замовчуванням — ні.
 */
function snapPalette(cells, size, paletteHex, { dither, bgRemove }) {
  const paletteRgb = paletteHex.map(hexToRgb);
  const work = Float32Array.from(cells);
  const out = new Int16Array(size * size).fill(EMPTY);
  const cut = (bgRemove / 100) * 255;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const p = i * 4;
      const r = work[p];
      const g = work[p + 1];
      const b = work[p + 2];
      // Прозоре або надто темне тло лишається порожнім: у грі це
      // «не зафарбовані» клітинки, і вони мають лишатись такими.
      if (cells[p + 3] < 128 || (bgRemove > 0 && luma(r, g, b) < cut)) continue;

      const idx = nearestIndex(r, g, b, paletteRgb);
      out[i] = idx;
      if (!dither) continue;

      const chosen = paletteRgb[idx];
      const er = r - chosen[0];
      const eg = g - chosen[1];
      const eb = b - chosen[2];
      const spread = (nx, ny, k) => {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) return;
        const n = (ny * size + nx) * 4;
        work[n] += er * k;
        work[n + 1] += eg * k;
        work[n + 2] += eb * k;
      };
      spread(x + 1, y, 7 / 16);
      spread(x - 1, y + 1, 3 / 16);
      spread(x, y + 1, 5 / 16);
      spread(x + 1, y + 1, 1 / 16);
    }
  }
  return out;
}

/**
 * Крапки — одиночні клітинки чужого кольору посеред рівної плями.
 *
 * Рахуємо не просто «колір не як у сусідів»: на межі літери майже кожна
 * клітинка унікальна, і такий лічильник кричав би завжди. Крапка — це
 * коли навколо клітинки ОДНОРІДНЕ поле (більшість сусідів одного
 * кольору), а вона з нього вибивається. Саме це й робить дизеринг на
 * плоскій графіці, і саме це коштує гравцеві окремого пошуку: деталь
 * на межі він домалює по ходу, а крапку в білому полі мусить вистежити.
 */
function speckleCells(pixels, size) {
  let speckles = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = pixels[y * size + x];
      if (v < 0) continue;
      const tally = new Map();
      let neighbours = 0;
      let mine = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const n = pixels[ny * size + nx];
          neighbours++;
          if (n === v) mine++;
          else tally.set(n, (tally.get(n) || 0) + 1);
        }
      }
      if (mine || !neighbours) continue;
      const top = Math.max(...tally.values());
      // Дві третини однорідного оточення — це вже «рівна пляма».
      if (top >= neighbours * 0.66) speckles++;
    }
  }
  return speckles;
}

/**
 * Викидає невикористані кольори й перенумеровує індекси.
 *
 * Палітра події — це не метадані, а панель вибору кольору в гравця.
 * Кожен зайвий відтінок, який ніде не зустрічається, змушує його
 * гортати список даремно.
 */
function compactPalette(pixels, paletteHex) {
  const remap = new Map();
  const palette = [];
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i];
    if (v < 0) continue;
    if (!remap.has(v)) {
      remap.set(v, palette.length);
      palette.push(paletteHex[v]);
    }
    pixels[i] = remap.get(v);
  }
  return palette.length ? palette : [paletteHex[0] || '#000000'];
}

// ══════════════════════════════════════════════════════════════
// СИЛУЕТ ДЛЯ ЩОДЕННОГО ВИКЛИКУ
// ══════════════════════════════════════════════════════════════

function signalOf(cells, size, useAlpha) {
  const n = size * size;
  const values = new Uint8Array(n);
  const alphas = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    alphas[i] = cells[p + 3];
    values[i] = useAlpha ? cells[p + 3] : luma(cells[p], cells[p + 1], cells[p + 2]);
  }
  return { values, alphas, useAlpha };
}

/**
 * Поріг за методом Отсу: максимізуємо міжкласову дисперсію гістограми.
 *
 * Фіксовані 50% яскравості й були тією помилкою, через яку темний
 * логотип давав порожню маску. Отсу не має «улюбленого» значення —
 * він шукає розрив у самій картинці, тому працює і на темному, і на
 * вибіленому джерелі.
 *
 * Повертаємо не класичне t (останній рівень тла), а t+1 — перший
 * рівень фігури. Тоді значення можна порівнювати через `>=` усюди,
 * без зміщень на кожному виклику.
 *
 * Разом із порогом віддаємо `separability` — ту саму міжкласову
 * дисперсію, поділену на повну (у Отсу це η). Це відповідь на питання,
 * якого сам поріг не ставить: а чи БУЛО тут що ділити. Близько до 1 —
 * гістограма має дві чіткі моди, тобто фігуру й тло. Близько до 0 —
 * суцільний континуум яскравостей, і поріг просто ріже його навпіл
 * у довільному місці. Без цього числа автопоріг завжди виглядає
 * впевненим, навіть коли ділити нічого.
 */
function otsu(values) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < values.length; i++) hist[values[i]]++;
  const total = values.length;

  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  const mean = sum / total;
  let variance = 0;
  for (let i = 0; i < 256; i++) variance += hist[i] * (i - mean) ** 2;
  variance /= total;

  let sumB = 0;
  let wB = 0;
  let best = 128;
  let bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return {
    threshold: Math.min(255, best + 1),
    separability: variance > 0 ? Math.min(1, bestVar / (total * total * variance)) : 0,
  };
}

function buildMask(signal, size, threshold, invert) {
  const { values, alphas } = signal;
  const mask = new Uint8Array(size * size);
  for (let i = 0; i < mask.length; i++) {
    // Прозоре — поза фігурою за будь-якого порогу.
    if (alphas[i] < 24) continue;
    const on = values[i] >= threshold;
    mask[i] = (invert ? !on : on) ? 1 : 0;
  }
  return mask;
}

/**
 * Прибирає одиночні пікселі й затягує одиночні дірки.
 *
 * Без цього фотографія дає «сіль і перець»: поодинокі клітинки, які
 * гравець фізично не накриє прямокутником 1×1, витративши на них
 * цілий кидок. Такі клітинки лише псують задачу.
 */
function despeckleMask(mask, size) {
  const out = Uint8Array.from(mask);
  const at = (x, y) => (x < 0 || y < 0 || x >= size || y >= size ? 0 : mask[y * size + x]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx || dy) n += at(x + dx, y + dy);
        }
      }
      const i = y * size + x;
      if (mask[i] && n <= 1) out[i] = 0;        // самотній піксель
      else if (!mask[i] && n >= 7) out[i] = 1;  // дірка в суцільній масі
    }
  }
  return out;
}

/**
 * Зв'язні області за чотирма сусідами.
 *
 * Один обхід на дві потреби: «лишити найбільшу фігуру» бере звідси
 * переможця, а оцінка силуету — саму кількість шматків. `want` каже,
 * що вважати областю: одиниці (фігура) чи нулі (тло й дірки в ньому).
 */
function findBlobs(mask, size, want = 1) {
  const seen = new Uint8Array(size * size);
  const blobs = [];
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] !== want || seen[start]) continue;
    const cells = [];
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      cells.push(i);
      const x = i % size;
      const y = (i / size) | 0;
      const neighbours = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nx, ny] of neighbours) {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const ni = ny * size + nx;
        if (mask[ni] === want && !seen[ni]) {
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    blobs.push(cells);
  }
  return blobs;
}

/**
 * Лишає лише найбільшу зв'язну область.
 * Корисно для фото з фоновим сміттям: головний обʼєкт лишається,
 * випадкові плями зникають.
 */
function largestBlob(mask, size) {
  const blobs = findBlobs(mask, size, 1);
  if (blobs.length <= 1) return mask;
  const best = blobs.reduce((a, b) => (a.length >= b.length ? a : b));
  const out = new Uint8Array(size * size);
  best.forEach((i) => { out[i] = 1; });
  return out;
}

/** Морфологія плюс підрахунок — рахувати треба вже очищену маску. */
function refineMask(mask, size, opts) {
  let out = mask;
  if (opts.despeckle) out = despeckleMask(out, size);
  if (opts.largestOnly) out = largestBlob(out, size);
  let count = 0;
  for (let i = 0; i < out.length; i++) count += out[i];
  return { mask: out, count };
}

const BUDGET_LOW = 0.70;
const BUDGET_HIGH = 0.85;
const BUDGET_HARD = 0.90;   // вище за це setCustomDaily відмовить

/**
 * Підганяє поріг під бюджет кидків доби.
 *
 * setCustomDaily відхиляє ціль, більшу за 90% бюджету, а надто дрібна
 * ціль робить добу нецікавою — генератор гри цілиться в ті самі 70–85%.
 * Кількість клітинок монотонна за порогом, тож двійковий пошук за
 * десяток кроків підводить до потрібного значення. Дешевше зробити це
 * тут, ніж дати адміну впертися в помилку вже на публікації.
 *
 * Після пошуку — короткий прохід по сусідніх порогах. Логотип із трьох
 * плоских кольорів дає не криву, а сходинку: між «самі літери» і «літери
 * з рамкою» немає нічого, і двійковий пошук легко проскакує потрібну
 * сходинку повз. Перебір околиці ловить її за копійки.
 */
function fitThresholdToBudget(signal, size, invert, opts, budget, start) {
  const countAt = (t) => refineMask(buildMask(signal, size, t, invert), size, opts).count;
  const aim = budget * (BUDGET_LOW + BUDGET_HIGH) / 2;
  const hard = budget * BUDGET_HARD;
  // Перевищення жорсткої межі гірше за будь-який недобір: таку добу
  // просто не опублікувати.
  const cost = (count) => (count < 12 ? Infinity : count > hard ? 1e6 + count : Math.abs(count - aim));

  let best = { threshold: start, count: countAt(start) };
  if (best.count >= budget * BUDGET_LOW && best.count <= budget * BUDGET_HIGH) return best;

  const consider = (threshold, count) => {
    if (cost(count) < cost(best.count)) best = { threshold, count };
  };

  let lo = 0;
  let hi = 255;
  // Напрям залежить від полярності: з інверсією зростання порогу
  // збільшує фігуру, без неї — зменшує.
  const falling = countAt(lo) >= countAt(hi);
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const count = countAt(mid);
    consider(mid, count);
    if ((count > aim) === falling) lo = mid;
    else hi = mid;
  }
  for (let t = Math.max(0, best.threshold - 12); t <= Math.min(255, best.threshold + 12); t++) {
    consider(t, countAt(t));
  }
  return best;
}

// ══════════════════════════════════════════════════════════════
// НАДІЙНІСТЬ СИЛУЕТУ
// ══════════════════════════════════════════════════════════════

/**
 * Межі, за якими маска перестає бути схожою на фігуру.
 *
 * Не вгадані: заміряні на контрольних масках, які перед тим оглянули
 * очима. Чіткий обʼєкт на однотонному тлі проходить із запасом за всіма,
 * плита логотипа не проходить за жодною — і між цими двома групами
 * значення не перетинаються.
 */
const SIL = {
  drift: 24,          // на скільки поріг має право відійти від Отсу
  // Одномодальна гістограма (шум, рівний градієнт) дає η близько 2/π ≈ 0.64
  // просто з арифметики — це підлога, а не результат. Справжній розділ
  // фігури й тла дає 0.85 і вище, тож усе нижче 0.70 — «ділити нічого».
  separability: 0.70,
  largestShare: 0.60, // частка найбільшого шматка в масці
  crumbs: 2,          // шматочки по 1–2 клітинки
  raggedness: 1.30,   // у скільки разів контур довший, ніж у суцільної плями
  solidity: 0.88,     // заповненість власного габариту
};

/**
 * Чи вийде з цієї маски фігура, яку взагалі можна впізнати.
 *
 * Автопоріг завжди щось повертає, і виглядає це однаково впевнено — що
 * для птаха на білому тлі, що для плити логотипа, де ділити нічого. Але
 * щоденний виклик бачать усі гравці світу одночасно й цілий день; ціна
 * помилки тут не «негарно», а «нецікаво всім». Тому рахуємо кілька
 * незалежних ознак і кажемо чесно.
 *
 * ЗСУВ ПОРОГУ. Підгін під бюджет задуманий як уточнення Отсу на кілька
 * одиниць. Коли він тягне поріг зі 105 на 20, він уже не уточнює, а
 * підміняє: кількість клітинок зійшлась, а разом з нею в маску зайшло
 * усе підряд. Найпростіша ознака, що фігури не знайшлось.
 *
 * ЗВИВИСТІСТЬ КОНТУРУ. Найсильніша з ознак. У суцільної плями площею A
 * межа має довжину близько 4·√A — це межа квадрата. Ділимо справжню
 * довжину межі на цю оцінку й отримуємо число, яке не залежить від
 * розміру фігури: близько 1 у птаха, 1.8 у плями з дірками, 2.5 у
 * лабіринту, який дає поріг по текстурі. Саме через незалежність від
 * розміру воно й працює: дрібна фігура з природи має відносно довгу
 * межу, і без нормування її б скарали ні за що.
 *
 * РОЗДРІБНЕНІСТЬ. Десяток дрібних шматків — це шум, а не силует: гравець
 * побачить розсип плям і не побачить обʼєкта.
 *
 * СУЦІЛЬНІСТЬ. Маска, що заповнює власний габарит майже повністю, — це
 * прямокутник. Звивистість тут якраз мінімальна, тому ознака потрібна
 * окремо: вгадувати прямокутник нецікаво.
 */
function silhouetteQuality(mask, size, count, info) {
  const flaws = [];
  let score = 1;
  const penalise = (weight, text) => {
    score -= weight;
    flaws.push(text);
  };

  // Альфа-канал задає форму однозначно, тож обидві ознаки, що міряють
  // якість порогу по яскравості, до неї не застосовні.
  if (!info.useAlpha) {
    const drift = Math.abs(info.threshold - info.otsu);
    if (drift > SIL.drift) {
      penalise(Math.min(0.45, 0.45 * drift / 72),
        `поріг відведено від Отсу ${info.otsu} до ${info.threshold}`);
    }
    if (info.separability < SIL.separability) {
      penalise(Math.min(0.30, 0.30 * (1 - info.separability / SIL.separability)),
        `тло й фігура майже не розділяються (${Math.round(info.separability * 100)}%)`);
    }
  }

  const at = (x, y) => (x < 0 || y < 0 || x >= size || y >= size ? 0 : mask[y * size + x]);
  let border = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Поза кадром вважаємо тлом: фігура, обрізана краєм полотна,
      // не має вдавати, ніби там її межа продовжується.
      if (mask[y * size + x]
        && (!at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1))) border++;
    }
  }
  const raggedness = count ? border / (4 * Math.sqrt(count)) : 0;
  if (raggedness > SIL.raggedness) {
    penalise(Math.min(0.45, 0.45 * (raggedness - SIL.raggedness) / 1.1),
      `контур у ${raggedness.toFixed(1)} раза довший, ніж у суцільної фігури`);
  }

  const blobs = findBlobs(mask, size, 1);
  const largest = blobs.reduce((a, b) => (a.length >= b.length ? a : b), []);
  const crumbs = blobs.filter((b) => b.length <= 2).length;
  const largestShare = count ? largest.length / count : 0;
  if (blobs.length > 1 && largestShare < SIL.largestShare) {
    penalise(0.22, `маска розсипана на ${blobs.length} шматків`);
  }
  if (crumbs > SIL.crumbs) {
    penalise(0.16, `${crumbs} шматочків по 1–2 клітинки`);
  }

  // Габарит — по найбільшому шматку: дрібні плями по кутах інакше
  // роздували б рамку й приховували, що сама фігура прямокутна.
  let x0 = size, y0 = size, x1 = -1, y1 = -1;
  for (const i of largest) {
    const x = i % size;
    const y = (i / size) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const boxArea = x1 < x0 ? 0 : (x1 - x0 + 1) * (y1 - y0 + 1);
  const solidity = boxArea ? largest.length / boxArea : 0;
  if (solidity > SIL.solidity) {
    penalise(0.18, 'фігура майже прямокутна — вгадувати нічого');
  }

  score = Math.max(0, Math.min(1, score));
  return {
    score,
    level: score >= 0.72 ? 'ok' : score >= 0.45 ? 'weak' : 'bad',
    flaws,
    blobs: blobs.length,
    raggedness,
    solidity,
  };
}

// ══════════════════════════════════════════════════════════════
// ПРОРАХУНОК
// ══════════════════════════════════════════════════════════════
function targetSize() {
  return P.mode === 'daily' ? P.size : currentEvent()?.size || 32;
}

function computeDaily(cells, size, grid) {
  const useAlpha = alphaIsMeaningful(grid);
  const signal = signalOf(cells, size, useAlpha);
  const { threshold: otsuAt, separability } = otsu(signal.values);
  const opts = { despeckle: P.despeckle, largestOnly: P.largestOnly };

  // Полярність визначаємо самі: якщо за автопорогом «фігурою» стало
  // більше двох третин кадру — фігура насправді темніша частина, а не
  // світліша. Для альфи такої двозначності немає: непрозоре і є фігура.
  let autoInvert = false;
  if (!useAlpha) {
    const probe = refineMask(buildMask(signal, size, otsuAt, false), size, opts);
    autoInvert = probe.count > size * size * 0.65;
  }
  const invert = P.invert ? !autoInvert : autoInvert;

  const budget = currentDay()?.budget || 0;
  let threshold = P.autoThreshold ? otsuAt : P.threshold;
  if (P.autoThreshold && budget) {
    threshold = fitThresholdToBudget(signal, size, invert, opts, budget, otsuAt).threshold;
  }

  const { mask, count } = refineMask(buildMask(signal, size, threshold, invert), size, opts);
  const info = { useAlpha, otsu: otsuAt, separability, threshold, autoInvert, invert };
  return {
    kind: 'daily',
    size,
    mask,
    targetCells: count,
    budget,
    info,
    quality: silhouetteQuality(mask, size, count, info),
  };
}

function computeBattle(cells, size) {
  const preset = PALETTES[P.palette];
  const limit = Math.max(2, Math.min(64, P.colors));
  const paletteHex = preset.colors
    ? preset.colors.slice(0, Math.max(2, Math.min(preset.colors.length, limit)))
    : octreePalette(cells, limit, (P.bgRemove / 100) * 255);

  const pixels = snapPalette(cells, size, paletteHex, { dither: P.dither, bgRemove: P.bgRemove });
  const palette = compactPalette(pixels, paletteHex);
  let filled = 0;
  for (let i = 0; i < pixels.length; i++) if (pixels[i] >= 0) filled++;

  return {
    kind: 'battle',
    size,
    pixels,
    palette,
    filledCount: filled,
    usedColors: palette.length,
    speckleCount: speckleCells(pixels, size),
  };
}

function compute() {
  if (!P.image) {
    P.grid = null;
    P.crop = null;
    P.cells = null;
    P.result = null;
    return null;
  }
  const size = targetSize();
  const grid = pixelGrid(P.image, P.pixelSize, P.sampling);
  applyAdjustments(grid.data, P);
  P.grid = grid;
  // Обрізаємо ПІСЛЯ підкрутки кольору: адмін бачить рамку вже такою,
  // якою її бачить детектор, і не гадає, чому межа поїхала.
  P.crop = P.autoCrop ? contentBox(grid) : null;
  P.cells = fitToCanvas(grid, size, P.fit, P.crop);

  P.result = P.mode === 'daily'
    ? computeDaily(P.cells, size, grid)
    : computeBattle(P.cells, size);

  // Ручний повзунок стартує звідти, де зупинився автомат — інакше
  // перше ж торкання відкидало б підбір і давало стрибок.
  if (P.mode === 'daily' && P.autoThreshold) P.threshold = P.result.info.threshold;
  return P.result;
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ
// ══════════════════════════════════════════════════════════════
const VIEW_HINT = 360;

/** Шахівниця під картинкою — щоб «порожньо» не читалось як «чорне». */
function drawChecker(ctx, view, step) {
  ctx.fillStyle = '#131222';
  ctx.fillRect(0, 0, view, view);
  ctx.fillStyle = '#1b1a30';
  for (let y = 0; y < view; y += step) {
    for (let x = 0; x < view; x += step) {
      if ((x / step + y / step) % 2) ctx.fillRect(x, y, step, step);
    }
  }
}

/**
 * Малює сітку size×size у полотно.
 * Збільшення — теж найближчим сусідом: розмиті межі клітинок звели б
 * нанівець усе, заради чого робилася пікселізація.
 */
function paintGrid(id, size, colorAt) {
  const cv = document.getElementById(id);
  if (!cv) return;
  const scale = Math.max(1, Math.round(VIEW_HINT / size));
  const view = size * scale;
  cv.width = view;
  cv.height = view;
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  drawChecker(ctx, view, Math.max(8, scale * 2));

  const buf = document.createElement('canvas');
  buf.width = size;
  buf.height = size;
  const bctx = buf.getContext('2d');
  const img = bctx.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const c = colorAt(i);
    if (!c) continue;
    img.data[i * 4] = c[0];
    img.data[i * 4 + 1] = c[1];
    img.data[i * 4 + 2] = c[2];
    img.data[i * 4 + 3] = c[3] ?? 255;
  }
  bctx.putImageData(img, 0, 0);
  ctx.drawImage(buf, 0, 0, view, view);
}

/**
 * Прев'ю «Оригінал» — з рамкою того, що реально доїде до полотна.
 *
 * Показуємо ЦІЛЕ зображення, а зрізане затемнюємо. Якби ми просто
 * показали обрізане, адмін не побачив би, що конвертер щось прибрав,
 * і не мав би шансу вимкнути обрізання, коли воно з'їло зайве.
 */
function drawSource() {
  const cv = document.getElementById('pix-src');
  if (!cv || !P.image) return;
  const S = VIEW_HINT;
  cv.width = S;
  cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#131222';
  ctx.fillRect(0, 0, S, S);

  const img = P.image;
  const k = Math.min(S / img.width, S / img.height);
  const vw = Math.round(img.width * k);
  const vh = Math.round(img.height * k);
  const vx = Math.round((S - vw) / 2);
  const vy = Math.round((S - vh) / 2);
  ctx.drawImage(img, vx, vy, vw, vh);
  if (!P.grid) return;

  // Прямокутник із координат сітки — у координати прев'ю: клітинка
  // сітки це `step` пікселів джерела.
  const r = sourceRect(P.grid, P.fit, P.crop);
  const step = P.grid.step;
  const rx = vx + Math.round((r.x * step) * k);
  const ry = vy + Math.round((r.y * step) * k);
  const rw = Math.max(1, Math.round(Math.min(img.width - r.x * step, r.w * step) * k));
  const rh = Math.max(1, Math.round(Math.min(img.height - r.y * step, r.h * step) * k));
  if (rx <= vx && ry <= vy && rw >= vw && rh >= vh) return;

  ctx.fillStyle = 'rgba(15, 14, 23, .72)';
  ctx.fillRect(0, 0, S, ry);
  ctx.fillRect(0, ry + rh, S, S - ry - rh);
  ctx.fillRect(0, ry, rx, rh);
  ctx.fillRect(rx + rw, ry, S - rx - rw, rh);

  ctx.fillStyle = '#00c2a8';
  ctx.fillRect(rx, ry, rw, 2);
  ctx.fillRect(rx, ry + rh - 2, rw, 2);
  ctx.fillRect(rx, ry, 2, rh);
  ctx.fillRect(rx + rw - 2, ry, 2, rh);
}

/** Середнє прев'ю — кольоровий піксель-арт до палітри й до порогу. */
function drawPixelated() {
  const size = targetSize();
  if (!P.cells) {
    paintGrid('pix-pix', size, () => null);
    return;
  }
  paintGrid('pix-pix', size, (i) => {
    const p = i * 4;
    return P.cells[p + 3] < 128 ? null : [P.cells[p], P.cells[p + 1], P.cells[p + 2], 255];
  });
}

function drawResult() {
  const size = targetSize();
  if (!P.result) {
    paintGrid('pix-out', size, () => null);
    return;
  }
  if (P.result.kind === 'daily') {
    const rgb = hexToRgb('#7c5cbf');
    paintGrid('pix-out', size, (i) => (P.result.mask[i] ? [...rgb, 255] : null));
  } else {
    const rgb = P.result.palette.map(hexToRgb);
    paintGrid('pix-out', size, (i) => {
      const v = P.result.pixels[i];
      return v >= 0 ? [...rgb[v], 255] : null;
    });
  }
}

// ══════════════════════════════════════════════════════════════
// ІНТЕРФЕЙС
// ══════════════════════════════════════════════════════════════
const fmtNum = (n) => new Intl.NumberFormat('uk').format(n);

function currentEvent() {
  return P.targets?.events?.find((e) => e.id === P.eventId) || null;
}

function currentDay() {
  return P.targets?.upcoming?.find((d) => d.dateKey === P.dateKey) || null;
}

function renderTargetControls() {
  const el = document.getElementById('pix-target-controls');
  if (!el || !P.targets) return;

  if (P.mode === 'daily') {
    el.innerHTML = `
      <div class="pix-field">
        <label>Доба публікації</label>
        <select id="pix-date" style="width:100%">
          ${P.targets.upcoming.map((d) => `
            <option value="${d.dateKey}"${d.dateKey === P.dateKey ? ' selected' : ''}>
              ${d.dateKey} · бюджет ${d.budget}${d.custom ? ' · вже підмінено' : ''}
            </option>`).join('')}
        </select>
      </div>
      <div class="tiny muted">Кидки доби згенеровані наперед, тож ціль має вміщатися в їхню сумарну площу.</div>`;
    el.querySelector('#pix-date').onchange = (e) => {
      P.dateKey = e.target.value;
      refresh();
    };
  } else {
    el.innerHTML = `
      <div class="pix-field">
        <label>Подія</label>
        <select id="pix-event" style="width:100%">
          ${P.targets.events.map((e) => `
            <option value="${e.id}"${e.id === P.eventId ? ' selected' : ''}>
              ${e.periodId} · ${e.size}×${e.size}${e.custom ? ' · вже підмінено' : ''}${e.started ? ' · уже малюють' : ''}
            </option>`).join('')}
        </select>
      </div>
      <div class="tiny muted">Розмір полотна задає сама подія — змінити його не можна.</div>`;
    el.querySelector('#pix-event').onchange = (e) => {
      P.eventId = e.target.value;
      refresh();
    };
  }
}

function slider(id, label, value, min, max, step, suffix = '') {
  return `
    <div class="pix-field">
      <label>${label}<span class="val" id="${id}-val">${value}${suffix}</span></label>
      <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}"
             data-suffix="${suffix}">
    </div>`;
}

function renderControls() {
  const el = document.getElementById('pix-controls');
  if (!el) return;

  // Розмір пікселя — головна ручка, як у pixelartvillage: усе інше
  // лише доводить результат, а форму задає саме він.
  const base = `
    ${slider('pix-px', 'Розмір пікселя', P.pixelSize, 1, 100, 1, ' px')}
    <div class="pix-readout" id="pix-readout">—</div>
    <div class="pix-field">
      <label>Дискретизація</label>
      <select id="pix-sampling" style="width:100%">
        <option value="nearest"${P.sampling === 'nearest' ? ' selected' : ''}>Найближчий сусід (чіткі межі)</option>
        <option value="average"${P.sampling === 'average' ? ' selected' : ''}>Усереднення (для фотографій)</option>
      </select>
    </div>
    <div class="pix-field">
      <label>Підгін під полотно</label>
      <select id="pix-fit" style="width:100%">
        <option value="cover"${P.fit === 'cover' ? ' selected' : ''}>Обрізати по центру</option>
        <option value="contain"${P.fit === 'contain' ? ' selected' : ''}>Вписати повністю</option>
      </select>
    </div>
    <label class="pix-check"><input type="checkbox" id="pix-crop"${P.autoCrop ? ' checked' : ''}> Зрізати однотонні поля</label>
    <div class="pix-note" id="pix-cropnote">—</div>
    <div class="pix-note" id="pix-fitnote">—</div>
    ${slider('pix-bright', 'Яскравість', P.brightness, -100, 200, 1)}
    ${slider('pix-contrast', 'Контраст', P.contrast, -100, 200, 1)}
    ${slider('pix-sat', 'Насиченість', P.saturation, -100, 200, 1)}`;

  if (P.mode === 'daily') {
    el.innerHTML = `
      ${base}
      <div class="pix-sep">Силует</div>
      ${slider('pix-size', 'Розмір поля', P.size, 12, 24, 2, '×')}
      <label class="pix-check"><input type="checkbox" id="pix-auto"${P.autoThreshold ? ' checked' : ''}> Автопоріг (Отсу + підгін під бюджет)</label>
      ${slider('pix-thr', 'Поріг', P.threshold, 0, 255, 1)}
      <div class="pix-note" id="pix-thrnote">—</div>
      <label class="pix-check"><input type="checkbox" id="pix-invert"${P.invert ? ' checked' : ''}> Перевернути полярність</label>
      <label class="pix-check" style="margin-top:7px"><input type="checkbox" id="pix-despeckle"${P.despeckle ? ' checked' : ''}> Прибрати одиночні пікселі</label>
      <label class="pix-check" style="margin-top:7px"><input type="checkbox" id="pix-largest"${P.largestOnly ? ' checked' : ''}> Лишити лише найбільшу фігуру</label>`;
  } else {
    const preset = PALETTES[P.palette];
    el.innerHTML = `
      ${base}
      <div class="pix-sep">Палітра</div>
      <div class="pix-field">
        <label>Набір кольорів</label>
        <select id="pix-palette" style="width:100%">
          ${Object.entries(PALETTES).map(([k, v]) =>
            `<option value="${k}"${k === P.palette ? ' selected' : ''}>${v.name}</option>`).join('')}
        </select>
      </div>
      ${preset.colors ? '' : slider('pix-colors', 'Кількість кольорів', P.colors, 2, 64, 1)}
      ${slider('pix-bg', 'Прибрати темне тло', P.bgRemove, 0, 60, 1, '%')}
      <label class="pix-check"><input type="checkbox" id="pix-dither"${P.dither ? ' checked' : ''}> Дизеринг — лише для фото з плавними переходами</label>
      <div class="pix-note">На фотографії з небом чи розмитим фоном дизеринг ховає смуги,
        які лишає мала палітра. На плоскій графіці — логотипі, іконці — робити йому нічого:
        він засіває рівні плями поодинокими клітинками чужого кольору, і кожну з них
        гравцеві доведеться шукати вручну.</div>
      <div class="pix-palette" id="pix-palette-preview"></div>`;
  }
  wireControls();
}

function wireControls() {
  const bind = (id, key, transform = Number) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.oninput = () => {
      P[key] = transform(el.type === 'checkbox' ? el.checked : el.value);
      const val = document.getElementById(`${id}-val`);
      if (val) val.textContent = el.value + (el.dataset.suffix || '');
      refresh(false);
    };
  };
  bind('pix-px', 'pixelSize');
  bind('pix-size', 'size');
  bind('pix-bright', 'brightness');
  bind('pix-contrast', 'contrast');
  bind('pix-sat', 'saturation');
  bind('pix-colors', 'colors');
  bind('pix-bg', 'bgRemove');
  bind('pix-invert', 'invert', Boolean);
  bind('pix-despeckle', 'despeckle', Boolean);
  bind('pix-largest', 'largestOnly', Boolean);
  bind('pix-dither', 'dither', Boolean);
  bind('pix-auto', 'autoThreshold', Boolean);
  bind('pix-crop', 'autoCrop', Boolean);

  // Дотик до повзунка порогу — це і є «беру керування на себе».
  const thr = document.getElementById('pix-thr');
  if (thr) {
    thr.oninput = () => {
      P.threshold = Number(thr.value);
      P.autoThreshold = false;
      const auto = document.getElementById('pix-auto');
      if (auto) auto.checked = false;
      const val = document.getElementById('pix-thr-val');
      if (val) val.textContent = thr.value;
      refresh(false);
    };
  }

  for (const [id, key] of [['pix-sampling', 'sampling'], ['pix-fit', 'fit']]) {
    const el = document.getElementById(id);
    if (el) {
      el.onchange = () => {
        P[key] = el.value;
        refresh();
      };
    }
  }

  const pal = document.getElementById('pix-palette');
  if (pal) {
    pal.onchange = () => {
      P.palette = pal.value;
      renderControls();
      refresh();
    };
  }
}

function renderPalettePreview() {
  const el = document.getElementById('pix-palette-preview');
  if (!el || P.result?.kind !== 'battle') return;
  el.innerHTML = P.result.palette
    .map((c) => `<span class="pix-swatch" style="background:${c}" title="${c}"></span>`)
    .join('');
}

/** Розміри сітки блоків — той самий лічильник, що й у pixelartvillage. */
function renderReadout() {
  const el = document.getElementById('pix-readout');
  if (!el) return;
  if (!P.grid) {
    el.textContent = 'Завантаж зображення, щоб побачити сітку';
    return;
  }
  const { w, h, step } = P.grid;
  const capped = step > Math.max(1, Math.round(P.pixelSize))
    ? ` · джерело завелике, крок піднято до ${step}`
    : '';
  el.textContent = `${w}px – ${h}px (${fmtNum(w * h)} px)${capped}`;
}

/**
 * Що саме зрізало обрізання полів.
 *
 * Обрізання змінює кадр без участі адміна, тож мовчати про нього не
 * можна: коли фігура раптом «під'їхала», причина має бути на екрані,
 * а не в голові в того, хто писав детектор.
 */
function renderCropNote() {
  const el = document.getElementById('pix-cropnote');
  if (!el) return;
  if (!P.autoCrop) {
    el.textContent = 'Поля лишаються — на полотно піде цілий кадр.';
    return;
  }
  if (!P.grid) {
    el.textContent = 'Однотонні поля навколо змісту зріжемо автоматично.';
    return;
  }
  const c = P.crop;
  if (!c || c.trimmed < 0.005) {
    el.textContent = 'Поля не знайдено — обрізати нічого.';
    return;
  }
  el.textContent = `Зрізано ${Math.round(c.trimmed * 100)}% кадру: лишилось ${c.w}×${c.h}`
    + ` із ${P.grid.w}×${P.grid.h}. Ці клітинки пішли на фігуру, а не на поле.`;
}

/**
 * Пояснює, що станеться з сіткою далі. Полотно гри фіксоване, тож
 * повзунок «розмір пікселя» не може дати довільний результат — але
 * мовчки ігнорувати його теж не можна: адмін має бачити коефіцієнт.
 */
function renderFitNote() {
  const el = document.getElementById('pix-fitnote');
  if (!el) return;
  const size = targetSize();
  const where = P.mode === 'daily' ? `поле ${size}×${size}` : `полотно події ${size}×${size}`;
  if (!P.grid) {
    el.textContent = `Ціль — ${where}.`;
    return;
  }
  const r = sourceRect(P.grid, P.fit, P.crop);
  const { w, h } = P.grid;
  const ratio = (P.fit === 'contain' ? Math.max(r.w, r.h) : Math.min(r.w, r.h)) / size;
  const native = nativePixelSize(P.image, size, P.fit, P.grid, P.crop);
  let verdict;
  if (ratio > 1.05) verdict = `стискаємо ще в ${ratio.toFixed(1)}× — частина блоків не доживе`;
  else if (ratio < 0.95) verdict = `розтягуємо в ${(1 / ratio).toFixed(1)}× — блоки стануть крупнішими`;
  else verdict = 'лягає один-в-один';

  // Коефіцієнт рахується від прямокутника, що реально їде на полотно, а не
  // від усієї сітки. Якщо вони різні — називаємо обидва, інакше числа не
  // сходяться в адміна в голові.
  const from = r.w === w && r.h === h
    ? `Сітка ${w}×${h}`
    : `Сітка ${w}×${h}, на полотно йде ${r.w}×${r.h}`;
  el.innerHTML = `${from} → ${where}: ${verdict}.
    ${native === P.pixelSize ? '' : `Рівно один-в-один вийде за розміру пікселя
    <button type="button" class="pix-link" id="pix-native">${native}</button>.`}`;

  const btn = document.getElementById('pix-native');
  if (btn) {
    btn.onclick = () => {
      P.pixelSize = native;
      const slide = document.getElementById('pix-px');
      if (slide) slide.value = String(native);
      const val = document.getElementById('pix-px-val');
      if (val) val.textContent = `${native} px`;
      refresh();
    };
  }
}

/** Що саме зробив автопоріг — інакше він виглядає як магія. */
function renderThresholdNote() {
  const el = document.getElementById('pix-thrnote');
  if (!el) return;
  if (P.mode !== 'daily' || !P.result?.info) {
    el.textContent = '—';
    return;
  }
  const { useAlpha, otsu: otsuAt, threshold, invert } = P.result.info;
  const parts = [
    `сигнал: ${useAlpha ? 'прозорість' : 'яскравість'}`,
    `Отсу ${otsuAt}`,
    P.autoThreshold && threshold !== otsuAt ? `підгін під бюджет → ${threshold}` : `поріг ${threshold}`,
    `фігура: ${invert ? 'темніша' : 'світліша'} область`,
  ];
  el.textContent = parts.join(' · ');

  // Повзунок має показувати те, що реально застосовано.
  const slide = document.getElementById('pix-thr');
  if (slide && P.autoThreshold) {
    slide.value = String(threshold);
    const val = document.getElementById('pix-thr-val');
    if (val) val.textContent = String(threshold);
  }
}

/**
 * Головна перевірка для щоденного виклику: чи вміщається фігура
 * в бюджет кидків доби. Це не косметика — задача поза бюджетом
 * фізично нерозвʼязна для всіх гравців світу одночасно.
 */
function renderVerdict() {
  const warn = document.getElementById('pix-warn');
  const stats = document.getElementById('pix-stats');
  const publish = document.getElementById('pix-publish');
  const download = document.getElementById('pix-download');
  if (!warn || !stats || !publish || !download) return;

  download.disabled = !P.result;
  if (!P.result) {
    warn.style.display = 'none';
    stats.textContent = '—';
    publish.disabled = true;
    return;
  }

  const grid = P.grid ? `сітка ${P.grid.w}×${P.grid.h} → ` : '';

  if (P.result.kind === 'daily') {
    const budget = P.result.budget;
    const cells = P.result.targetCells;
    const ratio = budget ? cells / budget : 0;
    stats.textContent = `${grid}${P.result.size}×${P.result.size} · ${cells} клітинок · бюджет ${budget}`;

    let cls = 'ok';
    let text = `Фігура займає ${cells} із ${budget} клітинок бюджету (${Math.round(ratio * 100)}%). Гарний баланс.`;
    if (!cells) {
      cls = 'bad';
      text = 'Фігура порожня. Спробуй увімкнути автопоріг або перевернути полярність.';
    } else if (cells < 12) {
      cls = 'bad';
      text = `Лише ${cells} клітинок — сервер відхилить таку фігуру як майже порожню.`;
    } else if (ratio > 0.9) {
      cls = 'bad';
      text = `Ціль ${cells} клітинок не вміститься в бюджет ${budget}: задача стане нерозвʼязною. Підніми поріг або зменш розмір поля.`;
    } else if (ratio > BUDGET_HIGH) {
      cls = 'warn';
      text = `${Math.round(ratio * 100)}% бюджету — надто тісно. Ідеал лишиться недосяжним навіть за бездоганної гри.`;
    } else if (ratio < 0.5) {
      cls = 'warn';
      text = `Лише ${Math.round(ratio * 100)}% бюджету — задача вийде надто легкою. Збільш фігуру або розмір поля.`;
    }
    warn.className = `pix-warn ${cls}`;
    warn.textContent = text;
    warn.style.display = '';
    publish.disabled = cls === 'bad';
  } else {
    const ev = currentEvent();
    const speckles = P.result.speckleCount;
    stats.textContent = `${grid}${P.result.size}×${P.result.size} · ${P.result.filledCount} пікселів`
      + ` · ${P.result.usedColors} кольорів · ${speckles} крапок`;
    let cls = 'ok';
    let text = `Картинка готова: ${P.result.filledCount} пікселів, ${P.result.usedColors} кольорів у палітрі.`;
    if (P.result.filledCount < 20) {
      cls = 'bad';
      text = 'Замало зафарбованих пікселів — послаб «прибрати темне тло».';
    } else if (ev?.started) {
      cls = 'bad';
      text = 'Клани вже почали малювати цю подію. Підміна цілі знецінить їхню роботу — обери наступну подію.';
    } else if (speckles > P.result.filledCount * 0.025) {
      // Крапки — не косметика, а ручна робота для гравця, тож про них
      // попереджаємо раніше, ніж про завелику палітру.
      cls = 'warn';
      text = `${speckles} одиночних крапок (${Math.round(100 * speckles / P.result.filledCount)}%)`
        + ' посеред рівних плям — кожну гравець мусить вистежити й зафарбувати окремо.'
        + (P.dither ? ' Найпростіше — вимкнути дизеринг.' : ' Спробуй менше кольорів або усереднення.');
    } else if (P.result.usedColors > 24) {
      cls = 'warn';
      text = `${P.result.usedColors} кольорів — палітра завелика: гравцям доведеться довго шукати потрібний відтінок.`;
    }
    warn.className = `pix-warn ${cls}`;
    warn.textContent = text;
    warn.style.display = '';
    publish.disabled = cls === 'bad';
  }
}

/**
 * Окремий блок про надійність силуету.
 *
 * Свідомо НЕ блокує публікацію: адмін може знати, що робить, або
 * домалювати фігуру вручну потім. Але й промовчати не можна — щоденний
 * виклик один на всю добу й на всіх, і опублікувати наосліп пляму
 * замість фігури не має бути легко.
 */
function renderSilhouetteQuality() {
  const el = document.getElementById('pix-quality');
  if (!el) return;
  const q = P.result?.kind === 'daily' ? P.result.quality : null;
  if (!q || q.level === 'ok') {
    el.style.display = 'none';
    return;
  }
  const pct = Math.round(q.score * 100);
  const head = q.level === 'bad'
    ? `Надійність силуету ${pct}% — з цього зображення доброї фігури не вийде.`
    : `Надійність силуету ${pct}% — фігура вийшла сумнівною.`;
  el.className = `pix-warn ${q.level === 'bad' ? 'bad' : 'warn'}`;
  el.innerHTML = `<b>${head}</b><br>Що не так: ${escapeHtml(q.flaws.join('; '))}.
    <br>Щоденний виклик тримається на одному чіткому обʼєкті на однотонному тлі —
    силуеті тварини, предмета, знака. Логотип, колаж чи скріншот розділити на
    фігуру й тло нічим: поріг ріже їх у довільному місці. Публікація не
    заблокована — але подивись на прев'ю ще раз.`;
  el.style.display = '';
}

// ══════════════════════════════════════════════════════════════
// ОНОВЛЕННЯ
// ══════════════════════════════════════════════════════════════
let refreshTimer = null;

function refresh(immediate = true) {
  // Повзунки шлють подію на кожен піксель руху; прорахунок 48×48 з
  // дизерингом на кожен такий крок помітно гальмує інтерфейс.
  clearTimeout(refreshTimer);
  const run = () => {
    compute();
    // Прев'ю джерела малюємо ПІСЛЯ прорахунку: рамка обрізання живе
    // в координатах сітки, а сітку щойно перерахували.
    drawSource();
    drawPixelated();
    drawResult();
    renderReadout();
    renderCropNote();
    renderFitNote();
    renderThresholdNote();
    renderPalettePreview();
    renderVerdict();
    renderSilhouetteQuality();
  };
  if (immediate) run();
  else refreshTimer = setTimeout(run, 90);
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ ФАЙЛУ
// ══════════════════════════════════════════════════════════════
function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    snack('Це не зображення', 'bad');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      P.image = img;
      P.fileName = file.name;
      const info = document.getElementById('pix-source-info');
      if (info) {
        info.textContent = `${file.name} · ${img.width}×${img.height} · ${(file.size / 1024).toFixed(0)} КБ`;
      }
      refresh();
    };
    img.onerror = () => snack('Не вдалося прочитати зображення', 'bad');
    img.src = reader.result;
  };
  reader.onerror = () => snack('Не вдалося прочитати файл', 'bad');
  reader.readAsDataURL(file);
}

function wireDropzone() {
  const zone = document.getElementById('pix-drop');
  const input = document.getElementById('pix-file');
  if (!zone || !input) return;

  zone.onclick = () => input.click();
  input.onchange = () => loadFile(input.files[0]);

  ['dragenter', 'dragover'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add('over');
    }));
  ['dragleave', 'drop'].forEach((ev) =>
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove('over');
    }));
  zone.addEventListener('drop', (e) => loadFile(e.dataTransfer?.files?.[0]));

  // Вставка з буфера — найшвидший шлях, коли зображення вже скопійоване.
  document.addEventListener('paste', (e) => {
    if (!document.getElementById('tab-pixelize')?.classList.contains('active')) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (item) loadFile(item.getAsFile());
  });
}

// ══════════════════════════════════════════════════════════════
// ПУБЛІКАЦІЯ
// ══════════════════════════════════════════════════════════════
async function publish() {
  if (!P.result) return;
  const btn = document.getElementById('pix-publish');
  const status = document.getElementById('pix-status');
  btn.disabled = true;
  status.className = 'export-status';
  status.textContent = 'Публікуємо…';

  try {
    if (P.result.kind === 'daily') {
      await api('POST', '/api/admin/custom/daily', {
        dateKey: P.dateKey,
        size: P.result.size,
        mask: Array.from(P.result.mask),
        name: nameFromFile(),
        sourceName: P.fileName,
      });
      toast('🧩', 'Опубліковано', `Щоденний виклик ${P.dateKey}`, 'var(--green)');
    } else {
      await api('POST', '/api/admin/custom/battle', {
        eventId: P.eventId,
        size: P.result.size,
        pixels: Array.from(P.result.pixels),
        palette: P.result.palette,
        name: nameFromFile(),
        sourceName: P.fileName,
      });
      toast('🎨', 'Опубліковано', `Подія ${P.eventId}`, 'var(--green)');
    }
    status.className = 'export-status done';
    status.textContent = 'Готово';
    await loadTargets();
  } catch (err) {
    status.className = 'export-status bad';
    status.textContent = err.message;
    snack(err.message, 'bad');
  } finally {
    btn.disabled = false;
  }
}

function nameFromFile() {
  const base = (P.fileName || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return base ? base.slice(0, 40) : 'Власна фігура';
}

/** Завантажує результат як PNG — щоб перевірити його поза грою. */
function downloadPng() {
  if (!P.result) return;
  const size = P.result.size;
  const scale = Math.max(1, Math.floor(512 / size));
  const cv = document.createElement('canvas');
  cv.width = size * scale;
  cv.height = size * scale;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#0f0e17';
  ctx.fillRect(0, 0, cv.width, cv.height);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const color = P.result.kind === 'daily'
        ? (P.result.mask[i] ? '#7c5cbf' : null)
        : (P.result.pixels[i] >= 0 ? P.result.palette[P.result.pixels[i]] : null);
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x * scale, y * scale, scale, scale);
    }
  }
  cv.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `plosha-${P.result.kind}-${size}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }, 'image/png');
}

// ══════════════════════════════════════════════════════════════
// ОПУБЛІКОВАНЕ
// ══════════════════════════════════════════════════════════════
async function loadTargets() {
  try {
    const data = await api('GET', '/api/admin/custom');
    P.targets = data;
    P.published = data.custom;
    if (!P.dateKey) P.dateKey = data.upcoming[0]?.dateKey || null;
    if (!P.eventId) P.eventId = data.events.find((e) => !e.started)?.id || data.events[0]?.id || null;
    renderTargetControls();
    renderPublished();
    refresh();
  } catch (err) {
    snack(err.message, 'bad');
  }
}

function renderPublished() {
  const el = document.getElementById('pix-published');
  if (!el || !P.published) return;
  const rows = [];

  for (const d of P.published.daily) {
    rows.push(`<div class="pub-row">
      <span>🧩</span>
      <span class="pub-name">${escapeHtml(d.name)}</span>
      <span class="pub-when">${d.dateKey} · ${d.targetCells} кл.</span>
      <button class="btn btn-ghost btn-xs" data-clear-daily="${d.dateKey}">Зняти</button>
    </div>`);
  }
  for (const b of P.published.battle) {
    rows.push(`<div class="pub-row">
      <span>🎨</span>
      <span class="pub-name">${escapeHtml(b.name)}</span>
      <span class="pub-when">${escapeHtml(b.eventId)} · ${b.size}×${b.size}</span>
      <button class="btn btn-ghost btn-xs" data-clear-battle="${escapeHtml(b.eventId)}">Зняти</button>
    </div>`);
  }

  el.innerHTML = rows.length
    ? rows.join('')
    : '<div class="tiny muted">Поки нічого не підмінено — гра використовує згенерований контент.</div>';

  el.querySelectorAll('[data-clear-daily]').forEach((btn) => {
    btn.onclick = () => clearCustom('daily', btn.dataset.clearDaily);
  });
  el.querySelectorAll('[data-clear-battle]').forEach((btn) => {
    btn.onclick = () => clearCustom('battle', btn.dataset.clearBattle);
  });
}

async function clearCustom(kind, key) {
  try {
    const url = kind === 'daily' ? '/api/admin/custom/daily/clear' : '/api/admin/custom/battle/clear';
    await api('POST', url, kind === 'daily' ? { dateKey: key } : { eventId: key });
    snack('Знято — гра повернулась до згенерованого контенту', 'ok');
    await loadTargets();
  } catch (err) {
    snack(err.message, 'bad');
  }
}

// ══════════════════════════════════════════════════════════════
// СТАРТ
// ══════════════════════════════════════════════════════════════
function resultCaption() {
  return P.mode === 'daily' ? 'Силует-ціль' : 'Після палітри';
}

export function initPixelize() {
  const intro = document.getElementById('pixelize-intro');
  if (intro) {
    intro.innerHTML = `
      Конвертація відбувається <b>повністю у твоєму браузері</b> — фото нікуди
      не надсилається, на сервер їде лише готова сітка. Конвеєр повторює
      <a href="https://pixelartvillage.com/" target="_blank" rel="noopener noreferrer">pixelartvillage.com</a>:
      зменшення найближчим сусідом, потім яскравість → контраст → насиченість,
      потім прив'язка до палітри. Публічного API той сервіс не має, тож
      інтегрувати нічого — конвертер тут власний.`;
  }

  const modeTabs = document.getElementById('pix-mode');
  if (modeTabs) {
    modeTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      P.mode = btn.dataset.mode;
      modeTabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
      const cap = document.getElementById('pix-result-caption');
      if (cap) cap.textContent = resultCaption();
      renderTargetControls();
      renderControls();
      refresh();
    });
  }

  document.getElementById('pix-publish').onclick = publish;
  document.getElementById('pix-download').onclick = downloadPng;

  wireDropzone();
  renderControls();
  const cap = document.getElementById('pix-result-caption');
  if (cap) cap.textContent = resultCaption();
  loadTargets();
}
