/**
 * КОНВЕРТЕР ФОТО У PIXEL ART.
 *
 * Дає адміністратору зробити з будь-якої фотографії контент для двох
 * режимів: силует-ціль для «Щоденного виклику» або кольорову картинку
 * для «Pixel Art Battle».
 *
 * ── ЧОМУ КОНВЕРТАЦІЯ ТУТ, А НЕ ЧЕРЕЗ pixelartvillage.com ──────────
 * Сервіс, на який орієнтувалися, працює ПОВНІСТЮ в браузері: він не має
 * публічного API (перевірено — /api* віддає 404, палітри зберігаються
 * у localStorage користувача). Інтегрувати там нічого: викликати нічого,
 * а вивантажувати чужий фронтенд у себе було б і крихко, і неввічливо.
 *
 * Тому тут відтворено той самий набір можливостей — розмір пікселя,
 * палітра з готових наборів або витягнута з самого зображення, кількість
 * кольорів, дизеринг — і теж повністю в браузері. Фото нікуди не
 * надсилається; на сервер їде лише готова сітка індексів.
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
  auto: { name: 'З зображення', colors: null },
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

// ══════════════════════════════════════════════════════════════
// СТАН
// ══════════════════════════════════════════════════════════════
const P = {
  image: null,        // HTMLImageElement
  fileName: '',
  mode: 'daily',      // daily | battle
  targets: null,      // { upcoming, events } з сервера
  published: null,

  // Спільні налаштування
  size: 16,
  brightness: 0,
  contrast: 0,

  // Daily
  dateKey: null,
  threshold: 50,
  invert: false,
  despeckle: true,
  largestOnly: false,

  // Battle
  eventId: null,
  palette: 'auto',
  colors: 12,
  dither: true,
  bgRemove: 0,

  // Результат останнього прорахунку
  result: null,
};

// ══════════════════════════════════════════════════════════════
// ОБРОБКА ЗОБРАЖЕННЯ
// ══════════════════════════════════════════════════════════════

/**
 * Зменшує зображення до сітки size×size усередненням по блоках.
 *
 * Саме усереднення, а не найближчий сусід: фотографія, прорідена
 * «через піксель», перетворюється на шум, бо випадково вибрані точки
 * не представляють свою область. Середнє дає чистий, читабельний результат.
 */
function downsample(img, size) {
  const src = document.createElement('canvas');
  // Проміжний розмір кратний цілі — так кожен блок ділиться рівно.
  const work = size * Math.max(1, Math.floor(Math.min(img.width, img.height) / size));
  src.width = work;
  src.height = work;
  const sctx = src.getContext('2d', { willReadFrequently: true });

  // Обрізаємо по центру до квадрата: полотна гри квадратні.
  const side = Math.min(img.width, img.height);
  sctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, work, work);

  const data = sctx.getImageData(0, 0, work, work).data;
  const block = work / size;
  const out = new Array(size * size);

  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      const x0 = Math.floor(gx * block);
      const y0 = Math.floor(gy * block);
      const x1 = Math.floor((gx + 1) * block);
      const y1 = Math.floor((gy + 1) * block);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * work + x) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3];
          n++;
        }
      }
      out[gy * size + gx] = n
        ? [Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round(a / n)]
        : [0, 0, 0, 0];
    }
  }
  return out;
}

/** Яскравість і контраст — фото рідко готове до порогової обробки як є. */
function adjust(cells, brightness, contrast) {
  if (!brightness && !contrast) return cells;
  const c = (contrast / 100) * 255;
  const f = (259 * (c + 255)) / (255 * (259 - c));
  const b = (brightness / 100) * 255;
  const clamp = (v) => Math.max(0, Math.min(255, v));
  return cells.map(([r, g, bl, a]) => [
    clamp(f * (r - 128) + 128 + b),
    clamp(f * (g - 128) + 128 + b),
    clamp(f * (bl - 128) + 128 + b),
    a,
  ]);
}

const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// ══════════════════════════════════════════════════════════════
// СИЛУЕТ ДЛЯ ЩОДЕННОГО ВИКЛИКУ
// ══════════════════════════════════════════════════════════════

/**
 * Перетворює сітку на маску 0/1.
 *
 * Поріг рахується від яскравості, але прозорі пікселі відкидаються
 * одразу: у PNG з вирізаним тлом саме прозорість, а не колір, каже,
 * де закінчується фігура.
 */
function toMask(cells, size, { threshold, invert }) {
  const mask = new Uint8Array(size * size);
  const cut = (threshold / 100) * 255;
  for (let i = 0; i < cells.length; i++) {
    const [, , , a] = cells[i];
    if (a < 128) { mask[i] = 0; continue; }
    const on = luma(cells[i]) >= cut;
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
function despeckle(mask, size) {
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
 * Лишає лише найбільшу зв'язну область.
 * Корисно для фото з фоновим сміттям: головний обʼєкт лишається,
 * випадкові плями зникають.
 */
function largestBlob(mask, size) {
  const seen = new Int32Array(size * size).fill(-1);
  const blobs = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start] >= 0) continue;
    const id = blobs.length;
    const cells = [];
    const stack = [start];
    seen[start] = id;
    while (stack.length) {
      const i = stack.pop();
      cells.push(i);
      const x = i % size;
      const y = (i / size) | 0;
      const neighbours = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nx, ny] of neighbours) {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const ni = ny * size + nx;
        if (mask[ni] && seen[ni] < 0) {
          seen[ni] = id;
          stack.push(ni);
        }
      }
    }
    blobs.push(cells);
  }
  if (blobs.length <= 1) return mask;
  const best = blobs.reduce((a, b) => (a.length >= b.length ? a : b));
  const out = new Uint8Array(size * size);
  best.forEach((i) => { out[i] = 1; });
  return out;
}

// ══════════════════════════════════════════════════════════════
// КВАНТИЗАЦІЯ КОЛЬОРУ
// ══════════════════════════════════════════════════════════════

/**
 * Медіанний зріз: рекурсивно ділимо кольоровий куб по каналу з
 * найбільшим розкидом. Дає збалансовану палітру й, на відміну від
 * k-means, детермінований — та сама картинка завжди дає ту саму палітру.
 */
function medianCut(pixels, targetColors) {
  if (!pixels.length) return ['#000000'];
  const depth = Math.max(1, Math.ceil(Math.log2(targetColors)));

  function split(box, level) {
    if (level === 0 || box.length <= 1) {
      const n = box.length || 1;
      const sum = box.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1], acc[2] + p[2]], [0, 0, 0]);
      return [[Math.round(sum[0] / n), Math.round(sum[1] / n), Math.round(sum[2] / n)]];
    }
    let channel = 0;
    let widest = -1;
    for (let c = 0; c < 3; c++) {
      let lo = 255;
      let hi = 0;
      for (const p of box) {
        if (p[c] < lo) lo = p[c];
        if (p[c] > hi) hi = p[c];
      }
      if (hi - lo > widest) { widest = hi - lo; channel = c; }
    }
    const sorted = box.slice().sort((a, b) => a[channel] - b[channel]);
    const mid = sorted.length >> 1;
    return [...split(sorted.slice(0, mid), level - 1), ...split(sorted.slice(mid), level - 1)];
  }

  const boxes = split(pixels, depth);
  // Прибираємо дублікати, які виникають на однорідних областях.
  const seen = new Map();
  for (const [r, g, b] of boxes) {
    const hex = rgbToHex(r, g, b);
    if (!seen.has(hex)) seen.set(hex, true);
  }
  return [...seen.keys()].slice(0, targetColors);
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

function nearest(rgb, paletteRgb) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < paletteRgb.length; i++) {
    const p = paletteRgb[i];
    // Зважена евклідова відстань: око чутливіше до зеленого.
    const dr = (rgb[0] - p[0]) * 0.30;
    const dg = (rgb[1] - p[1]) * 0.59;
    const db = (rgb[2] - p[2]) * 0.11;
    const d = dr * dr + dg * dg + db * db;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/**
 * Прив'язує сітку до палітри, за бажанням із дизерингом Флойда–Стейнберга.
 *
 * Дизеринг розкидає похибку по сусідах: на малій палітрі це рятує
 * градієнти, які інакше перетворюються на смуги.
 */
function quantize(cells, size, paletteHex, { dither, bgRemove }) {
  const paletteRgb = paletteHex.map(hexToRgb);
  const work = cells.map((c) => [c[0], c[1], c[2], c[3]]);
  const out = new Int16Array(size * size).fill(EMPTY);
  const cut = (bgRemove / 100) * 255;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const px = work[i];
      // Прозоре або надто темне тло — лишаємо порожнім: у грі це
      // «не зафарбовані» клітинки, і вони мають лишатись такими.
      if (px[3] < 128 || (bgRemove > 0 && luma(px) < cut)) {
        out[i] = EMPTY;
        continue;
      }
      const idx = nearest(px, paletteRgb);
      out[i] = idx;

      if (!dither) continue;
      const chosen = paletteRgb[idx];
      const err = [px[0] - chosen[0], px[1] - chosen[1], px[2] - chosen[2]];
      const spread = (nx, ny, k) => {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) return;
        const n = work[ny * size + nx];
        n[0] += err[0] * k;
        n[1] += err[1] * k;
        n[2] += err[2] * k;
      };
      spread(x + 1, y, 7 / 16);
      spread(x - 1, y + 1, 3 / 16);
      spread(x, y + 1, 5 / 16);
      spread(x + 1, y + 1, 1 / 16);
    }
  }
  return out;
}

// ══════════════════════════════════════════════════════════════
// ПРОРАХУНОК
// ══════════════════════════════════════════════════════════════
function compute() {
  if (!P.image) { P.result = null; return null; }

  const size = P.mode === 'daily' ? P.size : currentEvent()?.size || 32;
  const base = adjust(downsample(P.image, size), P.brightness, P.contrast);

  if (P.mode === 'daily') {
    let mask = toMask(base, size, { threshold: P.threshold, invert: P.invert });
    if (P.despeckle) mask = despeckle(mask, size);
    if (P.largestOnly) mask = largestBlob(mask, size);
    const targetCells = mask.reduce((s, v) => s + v, 0);
    P.result = { kind: 'daily', size, mask, targetCells };
  } else {
    const opaque = base.filter((c) => c[3] >= 128).map((c) => [c[0], c[1], c[2]]);
    const preset = PALETTES[P.palette];
    const paletteHex = preset.colors
      ? preset.colors.slice(0, Math.max(2, Math.min(preset.colors.length, P.colors)))
      : medianCut(opaque, P.colors);
    const pixels = quantize(base, size, paletteHex, { dither: P.dither, bgRemove: P.bgRemove });
    const used = new Set(Array.from(pixels).filter((v) => v >= 0));
    P.result = {
      kind: 'battle',
      size,
      pixels,
      palette: paletteHex,
      filledCount: used.size ? Array.from(pixels).filter((v) => v >= 0).length : 0,
      usedColors: used.size,
    };
  }
  return P.result;
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ
// ══════════════════════════════════════════════════════════════
function drawSource() {
  const cv = document.getElementById('pix-src');
  if (!cv || !P.image) return;
  const S = 320;
  cv.width = S;
  cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#131222';
  ctx.fillRect(0, 0, S, S);
  const side = Math.min(P.image.width, P.image.height);
  ctx.drawImage(P.image, (P.image.width - side) / 2, (P.image.height - side) / 2, side, side, 0, 0, S, S);
}

function drawResult() {
  const cv = document.getElementById('pix-out');
  if (!cv) return;
  const S = 320;
  cv.width = S;
  cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#131222';
  ctx.fillRect(0, 0, S, S);
  if (!P.result) return;

  const { size } = P.result;
  const cell = S / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      let color = null;
      if (P.result.kind === 'daily') {
        color = P.result.mask[i] ? '#3a3468' : null;
      } else {
        const v = P.result.pixels[i];
        color = v >= 0 ? P.result.palette[v] : null;
      }
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(Math.floor(x * cell), Math.floor(y * cell), Math.ceil(cell), Math.ceil(cell));
    }
  }
}

// ══════════════════════════════════════════════════════════════
// ІНТЕРФЕЙС
// ══════════════════════════════════════════════════════════════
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
      <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}">
    </div>`;
}

function renderControls() {
  const el = document.getElementById('pix-controls');
  if (!el) return;

  const common = `
    ${slider('pix-bright', 'Яскравість', P.brightness, -60, 60, 1)}
    ${slider('pix-contrast', 'Контраст', P.contrast, -60, 60, 1)}`;

  if (P.mode === 'daily') {
    el.innerHTML = `
      ${slider('pix-size', 'Розмір поля', P.size, 12, 24, 2, '×')}
      ${slider('pix-thr', 'Поріг силуету', P.threshold, 5, 95, 1, '%')}
      ${common}
      <label class="pix-check"><input type="checkbox" id="pix-invert"${P.invert ? ' checked' : ''}> Інвертувати (світле → фігура)</label>
      <label class="pix-check" style="margin-top:7px"><input type="checkbox" id="pix-despeckle"${P.despeckle ? ' checked' : ''}> Прибрати одиночні пікселі</label>
      <label class="pix-check" style="margin-top:7px"><input type="checkbox" id="pix-largest"${P.largestOnly ? ' checked' : ''}> Лишити лише найбільшу фігуру</label>`;
  } else {
    const preset = PALETTES[P.palette];
    el.innerHTML = `
      <div class="pix-field">
        <label>Палітра</label>
        <select id="pix-palette" style="width:100%">
          ${Object.entries(PALETTES).map(([k, v]) =>
            `<option value="${k}"${k === P.palette ? ' selected' : ''}>${v.name}</option>`).join('')}
        </select>
      </div>
      ${preset.colors ? '' : slider('pix-colors', 'Кількість кольорів', P.colors, 2, 32, 1)}
      ${slider('pix-bg', 'Прибрати темне тло', P.bgRemove, 0, 60, 1, '%')}
      ${common}
      <label class="pix-check"><input type="checkbox" id="pix-dither"${P.dither ? ' checked' : ''}> Дизеринг (плавніші градієнти)</label>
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
      if (val) val.textContent = el.value + (val.textContent.match(/[^\d.-]+$/)?.[0] || '');
      refresh(false);
    };
  };
  bind('pix-size', 'size');
  bind('pix-thr', 'threshold');
  bind('pix-bright', 'brightness');
  bind('pix-contrast', 'contrast');
  bind('pix-colors', 'colors');
  bind('pix-bg', 'bgRemove');
  bind('pix-invert', 'invert', Boolean);
  bind('pix-despeckle', 'despeckle', Boolean);
  bind('pix-largest', 'largestOnly', Boolean);
  bind('pix-dither', 'dither', Boolean);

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

/**
 * Головна перевірка для щоденного виклику: чи вміщається фігура
 * в бюджет кидків доби. Це не косметика — задача поза бюджетом
 * фізично нерозвʼязна для всіх гравців світу одночасно.
 */
function renderVerdict() {
  const warn = document.getElementById('pix-warn');
  const stats = document.getElementById('pix-stats');
  const publish = document.getElementById('pix-publish');
  if (!warn || !stats || !publish) return;

  if (!P.result) {
    warn.style.display = 'none';
    stats.textContent = '—';
    publish.disabled = true;
    return;
  }

  if (P.result.kind === 'daily') {
    const day = currentDay();
    const budget = day?.budget || 0;
    const cells = P.result.targetCells;
    const ratio = budget ? cells / budget : 0;
    stats.textContent = `${P.result.size}×${P.result.size} · ${cells} клітинок · бюджет ${budget}`;

    let cls = 'ok';
    let text = `Фігура займає ${cells} із ${budget} клітинок бюджету (${Math.round(ratio * 100)}%). Гарний баланс.`;
    if (!cells) {
      cls = 'bad';
      text = 'Фігура порожня — підбери поріг або інвертуй.';
    } else if (ratio > 0.9) {
      cls = 'bad';
      text = `Ціль ${cells} клітинок не вміститься в бюджет ${budget}: задача стане нерозвʼязною. Зменш розмір поля або підніми поріг.`;
    } else if (ratio > 0.85) {
      cls = 'warn';
      text = `${Math.round(ratio * 100)}% бюджету — надто тісно. Ідеал лишиться недосяжним навіть за бездоганної гри.`;
    } else if (ratio < 0.5) {
      cls = 'warn';
      text = `Лише ${Math.round(ratio * 100)}% бюджету — задача вийде надто легкою. Збільш поріг або розмір поля.`;
    }
    warn.className = `pix-warn ${cls}`;
    warn.textContent = text;
    warn.style.display = '';
    publish.disabled = cls === 'bad';
  } else {
    const ev = currentEvent();
    stats.textContent = `${P.result.size}×${P.result.size} · ${P.result.filledCount} пікселів · ${P.result.usedColors} кольорів`;
    let cls = 'ok';
    let text = `Картинка готова: ${P.result.filledCount} пікселів, ${P.result.usedColors} кольорів у палітрі.`;
    if (P.result.filledCount < 20) {
      cls = 'bad';
      text = 'Замало зафарбованих пікселів — послаб «прибрати темне тло».';
    } else if (ev?.started) {
      cls = 'bad';
      text = 'Клани вже почали малювати цю подію. Підміна цілі знецінить їхню роботу — обери наступну подію.';
    } else if (P.result.usedColors > 24) {
      cls = 'warn';
      text = `${P.result.usedColors} кольорів — палітра завелика: гравцям доведеться довго шукати потрібний відтінок.`;
    }
    warn.className = `pix-warn ${cls}`;
    warn.textContent = text;
    warn.style.display = '';
    publish.disabled = cls === 'bad';
  }
  document.getElementById('pix-download').disabled = !P.result;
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
    drawResult();
    renderPalettePreview();
    renderVerdict();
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
      drawSource();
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
        ? (P.result.mask[i] ? '#3a3468' : null)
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
    renderVerdict();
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
export function initPixelize() {
  const intro = document.getElementById('pixelize-intro');
  if (intro) {
    intro.innerHTML = `
      Конвертація відбувається <b>повністю у твоєму браузері</b> — фото нікуди
      не надсилається, на сервер їде лише готова сітка. Набір можливостей
      повторює <a href="https://pixelartvillage.com/" target="_blank" rel="noopener noreferrer">pixelartvillage.com</a>:
      публічного API той сервіс не має, тож інтегрувати нічого — конвертер тут власний.`;
  }

  const modeTabs = document.getElementById('pix-mode');
  if (modeTabs) {
    modeTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      P.mode = btn.dataset.mode;
      modeTabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
      const cap = document.getElementById('pix-result-caption');
      if (cap) cap.textContent = P.mode === 'daily' ? 'Силует-ціль' : 'Картинка для клану';
      renderTargetControls();
      renderControls();
      refresh();
    });
  }

  document.getElementById('pix-publish').onclick = publish;
  document.getElementById('pix-download').onclick = downloadPng;

  wireDropzone();
  renderControls();
  loadTargets();
}
