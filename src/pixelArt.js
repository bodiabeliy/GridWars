'use strict';
/**
 * Детермінований генератор pixel-art.
 *
 * Використовується двома режимами:
 *  - "Щоденний виклик" бере СИЛУЕТ (маску 0/1) як ціль для замощення прямокутниками;
 *  - "Pixel Art Battle" бере КОЛЬОРОВЕ зображення, яке клан відтворює пікселями.
 *
 * Усе виводиться з рядкового ключа, тому одна й та сама дата дає
 * одну й ту саму картинку на будь-якому сервері.
 */

const { createRng } = require('./rng');

const EMPTY = -1;

// ═══════════════════════════════════════════════════════════════
// БАНК СПРАЙТІВ
// Кожен спрайт — масив рядків однакової довжини.
// '.' — порожньо, інші символи — ключі у palette.
// ═══════════════════════════════════════════════════════════════
const SPRITES = [
  {
    id: 'heart',
    name: 'Серце',
    palette: { 1: '#e94560', 2: '#ff8fa3', 3: '#8b1e3f' },
    rows: [
      '................',
      '..3333....3333..',
      '.322221..122223.',
      '3222221111222223',
      '3222211111122223',
      '3222111111112223',
      '3221111111111223',
      '.32111111111123.',
      '.32111111111123.',
      '..321111111123..',
      '...3211111123...',
      '....32111123....',
      '.....321123.....',
      '......3223......',
      '.......33.......',
      '................',
    ],
  },
  {
    id: 'ghost',
    name: 'Привид',
    palette: { 1: '#f0eeff', 2: '#2e2c45', 3: '#7c5cbf', 4: '#c9c4f0' },
    rows: [
      '................',
      '.....111111.....',
      '...1111111111...',
      '..111111111111..',
      '.11111111111111.',
      '.11221111112211.',
      '.12222111122221.',
      '.12222111122221.',
      '.11221111112211.',
      '.11111111111111.',
      '.11113333331111.',
      '.11111111111111.',
      '.11111111111111.',
      '.44111144111144.',
      '.44..44..44..44.',
      '................',
    ],
  },
  {
    id: 'mushroom',
    name: 'Гриб',
    palette: { 1: '#e94560', 2: '#f0eeff', 3: '#ffd9a0', 4: '#c9976a' },
    rows: [
      '................',
      '.....111111.....',
      '...1122111211...',
      '..111111111111..',
      '.11211111112111.',
      '.11111211111111.',
      '1111111111111111',
      '1112111111121111',
      '.33333333333333.',
      '....33333333....',
      '.....344433.....',
      '.....344433.....',
      '.....344433.....',
      '....33344333....',
      '.....333333.....',
      '................',
    ],
  },
  {
    id: 'cat',
    name: 'Кіт',
    palette: { 1: '#fb923c', 2: '#34d399', 3: '#2e2c45', 4: '#ffd9a0' },
    rows: [
      '................',
      '..11........11..',
      '..1111....1111..',
      '..111111111111..',
      '.11111111111111.',
      '.11111111111111.',
      '.11221111112211.',
      '.11331111113311.',
      '.11111144111111.',
      '.11111144111111.',
      '.11113333331111.',
      '.11111111111111.',
      '..111111111111..',
      '...1111111111...',
      '....11....11....',
      '................',
    ],
  },
  {
    id: 'rocket',
    name: 'Ракета',
    palette: { 1: '#f0eeff', 2: '#00c2a8', 3: '#e94560', 4: '#ffd700' },
    rows: [
      '.......33.......',
      '......3333......',
      '......3113......',
      '.....311113.....',
      '.....111111.....',
      '.....122211.....',
      '.....122211.....',
      '.....111111.....',
      '....11111111....',
      '...1111111111...',
      '..331111111133..',
      '..331111111133..',
      '..33.111111.33..',
      '.....144441.....',
      '......4444......',
      '.......44.......',
    ],
  },
  {
    id: 'skull',
    name: 'Череп',
    palette: { 1: '#f0eeff', 2: '#2e2c45', 3: '#a8a4c8' },
    rows: [
      '................',
      '....11111111....',
      '..111111111111..',
      '.11111111111111.',
      '.11111111111111.',
      '.12211111112211.',
      '.12221111122211.',
      '.12211111112211.',
      '.11111122111111.',
      '.11111221111111.',
      '..111111111111..',
      '..112121212111..',
      '...1121212111...',
      '....33333333....',
      '.....333333.....',
      '................',
    ],
  },
  {
    id: 'tree',
    name: 'Дерево',
    palette: { 1: '#34d399', 2: '#059669', 3: '#8b5a2b', 4: '#c9976a' },
    rows: [
      '.......11.......',
      '......1111......',
      '.....112211.....',
      '....11122111....',
      '...1112211111...',
      '..111122111111..',
      '.11111221111111.',
      '1111112211111111',
      '..111122111111..',
      '...11122211111..',
      '.....113311.....',
      '.......33.......',
      '.......33.......',
      '......3443......',
      '.....344443.....',
      '................',
    ],
  },
  {
    id: 'fish',
    name: 'Рибка',
    palette: { 1: '#00c2a8', 2: '#f0eeff', 3: '#2e2c45', 4: '#7c5cbf' },
    rows: [
      '................',
      '.......44.......',
      '......4444......',
      '....11111111....',
      '..111111111111..',
      '.11111111111111.',
      '1122111111111111',
      '1133111111114111',
      '1133111111114111',
      '1122111111111111',
      '.11111111111111.',
      '..111111111111..',
      '....11111111....',
      '......4444......',
      '.......44.......',
      '................',
    ],
  },
  {
    id: 'crown',
    name: 'Корона',
    palette: { 1: '#ffd700', 2: '#e94560', 3: '#c9a227', 4: '#00c2a8' },
    rows: [
      '................',
      '..1..........1..',
      '.111...11...111.',
      '.111..1111..111.',
      '.111..1111..111.',
      '.11111111111111.',
      '.11112111211111.',
      '.11111111111111.',
      '.11114111411111.',
      '.11111111111111.',
      '.11112111211111.',
      '.33333333333333.',
      '.33333333333333.',
      '................',
      '................',
      '................',
    ],
  },
  {
    id: 'flower',
    name: 'Квітка',
    palette: { 1: '#e94560', 2: '#ffd700', 3: '#34d399', 4: '#059669' },
    rows: [
      '................',
      '....11....11....',
      '...1111..1111...',
      '...1111111111...',
      '....1122221.....',
      '.11111222211111.',
      '1111112222111111',
      '1111112222111111',
      '.11111222211111.',
      '....11222211....',
      '...1111331111...',
      '...1111331111...',
      '....11.33.11....',
      '.......33.4.....',
      '....4..33.......',
      '.....4433.......',
    ],
  },
  {
    id: 'diamond',
    name: 'Кристал',
    palette: { 1: '#00c2a8', 2: '#a7f3e0', 3: '#0e7c6b', 4: '#f0eeff' },
    rows: [
      '................',
      '................',
      '...111111111....',
      '..11222222211...',
      '.1122222222211..',
      '112222444222211.',
      '1122224442222211',
      '.11222444222211.',
      '..112224422111..',
      '...1122222111...',
      '....11222111....',
      '.....112111.....',
      '......1211......',
      '.......11.......',
      '................',
      '................',
    ],
  },
  {
    id: 'key',
    name: 'Ключ',
    palette: { 1: '#ffd700', 2: '#c9a227', 3: '#f0eeff' },
    rows: [
      '................',
      '.....111111.....',
      '....11222211....',
      '...1122..2211...',
      '...112....211...',
      '...112....211...',
      '...1122..2211...',
      '....11222211....',
      '.....111111.....',
      '.......11.......',
      '.......11.......',
      '.......1111.....',
      '.......11.......',
      '.......1111.....',
      '.......11.......',
      '................',
    ],
  },
];

// ═══════════════════════════════════════════════════════════════
// ВАЛІДАЦІЯ — падаємо одразу на старті, а не посеред івенту
// ═══════════════════════════════════════════════════════════════
function validateSprites() {
  for (const s of SPRITES) {
    if (!Array.isArray(s.rows) || s.rows.length === 0) {
      throw new Error(`Спрайт ${s.id}: порожній rows`);
    }
    const w = s.rows[0].length;
    s.rows.forEach((row, i) => {
      if (row.length !== w) {
        throw new Error(`Спрайт ${s.id}: рядок ${i} має ${row.length} символів, очікували ${w}`);
      }
      for (const ch of row) {
        if (ch !== '.' && !s.palette[ch]) {
          throw new Error(`Спрайт ${s.id}: символ "${ch}" у рядку ${i} відсутній у палітрі`);
        }
      }
    });
    s.width = w;
    s.height = s.rows.length;
    s.filled = s.rows.join('').split('').filter((c) => c !== '.').length;
    s.fillRatio = s.filled / (s.width * s.height);
  }
}
validateSprites();

// ═══════════════════════════════════════════════════════════════
// ПРОЦЕДУРНІ СТВОРІННЯ — нескінченна різноманітність
// Симетричний шум + згладжування + обведення = впізнавана "істота".
// ═══════════════════════════════════════════════════════════════
const CREATURE_PALETTES = [
  ['#e94560', '#ff8fa3', '#8b1e3f', '#f0eeff'],
  ['#00c2a8', '#a7f3e0', '#0e7c6b', '#f0eeff'],
  ['#7c5cbf', '#c9b6ff', '#4a3080', '#ffd700'],
  ['#fb923c', '#ffd9a0', '#a85512', '#2e2c45'],
  ['#34d399', '#a7f3d0', '#047857', '#f0eeff'],
  ['#f5a623', '#ffe08a', '#a06a00', '#2e2c45'],
];

function generateCreature(rng, size) {
  const w = size;
  const h = size;
  const half = Math.ceil(w / 2);
  const cells = new Int16Array(w * h).fill(EMPTY);

  // 1. Шум по лівій половині з ухилом до центру (краї рідше заповнені).
  const raw = [];
  for (let y = 0; y < h; y++) {
    raw[y] = [];
    for (let x = 0; x < half; x++) {
      const edgeY = Math.min(y, h - 1 - y) / (h / 2);
      const edgeX = x / half;
      const p = 0.18 + 0.72 * Math.min(1, edgeY * 1.25) * (0.45 + 0.55 * edgeX);
      raw[y][x] = rng.chance(p) ? 1 : 0;
    }
  }

  // 2. Згладжування клітинним автоматом — прибирає "сіль і перець".
  for (let pass = 0; pass < 2; pass++) {
    const next = raw.map((r) => r.slice());
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < half; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const ny = y + dy;
            const nx = x + dx;
            if (ny < 0 || ny >= h) continue;
            if (nx < 0) { n += raw[ny][0]; continue; } // дзеркало на осі
            if (nx >= half) continue;
            n += raw[ny][nx];
          }
        }
        next[y][x] = n >= 5 ? 1 : n <= 2 ? 0 : raw[y][x];
      }
    }
    for (let y = 0; y < h; y++) raw[y] = next[y];
  }

  // 3. Дзеркалимо, розфарбовуємо: тіло / підсвітка / обведення.
  const set = (x, y, v) => { if (x >= 0 && x < w && y >= 0 && y < h) cells[y * w + x] = v; };
  const get = (x, y) => (x < 0 || x >= w || y < 0 || y >= h ? EMPTY : cells[y * w + x]);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < half; x++) {
      if (!raw[y][x]) continue;
      set(x, y, 0);
      set(w - 1 - x, y, 0);
    }
  }

  // Обведення (індекс 2) по зовнішньому контуру.
  const outline = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (get(x, y) !== EMPTY) continue;
      const near = get(x - 1, y) === 0 || get(x + 1, y) === 0 || get(x, y - 1) === 0 || get(x, y + 1) === 0;
      if (near) outline.push(y * w + x);
    }
  }
  outline.forEach((i) => { cells[i] = 2; });

  // Підсвітка (індекс 1) на верхніх пікселях тіла.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (get(x, y) === 0 && get(x, y - 1) === EMPTY && rng.chance(0.75)) set(x, y, 1);
    }
  }

  // Очі (індекс 3) — робить блоб "живим".
  const eyeY = Math.floor(h * 0.4);
  for (let x = 0; x < half; x++) {
    const ex = half - 1 - x;
    if (get(ex, eyeY) === 0 && ex > 1) {
      set(ex, eyeY, 3);
      set(w - 1 - ex, eyeY, 3);
      break;
    }
  }

  return cells;
}

// ═══════════════════════════════════════════════════════════════
// СКЛАДАННЯ КАРТИНКИ
// ═══════════════════════════════════════════════════════════════

/** Малює спрайт у буфер із масштабуванням nearest-neighbour. */
function blitSprite(sprite, buf, bufW, ox, oy, scale, paletteMap) {
  for (let y = 0; y < sprite.height; y++) {
    for (let x = 0; x < sprite.width; x++) {
      const ch = sprite.rows[y][x];
      if (ch === '.') continue;
      const pi = paletteMap[ch];
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const px = ox + x * scale + sx;
          const py = oy + y * scale + sy;
          if (px < 0 || px >= bufW) continue;
          const idx = py * bufW + px;
          if (idx < 0 || idx >= buf.length) continue;
          buf[idx] = pi;
        }
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// МАЙСТЕР-ЗОБРАЖЕННЯ
//
// У Pixel Art Battle полотно кожного клану має власний розмір (росте зі
// складом), але картинка події — ОДНА для всіх. Тому композиція виводиться
// лише з ключа й малюється у «майстер» природної роздільності спрайтів,
// а під конкретне полотно вже пересемплюється.
//
// Раніше і кількість спрайтів, і сам потік випадковості залежали від size:
// два клани з різними полотнами відтворювали б РІЗНІ картинки, а порівняння
// їхніх результатів втрачало б сенс.
// ═══════════════════════════════════════════════════════════════

const MASTER_TILE = 16; // природна сторона спрайта в банку

// Композиція обмежена 1×1 і 2×2. Постер 3×3, який раніше з'являвся на
// полотні 48×48, після пересемплювання на 16×16 перетворюється на кашу —
// а тепер одну й ту саму картинку бачать і найменші полотна.
const COMPOSITION_WEIGHTS = [[1, 3], [2, 1]];

const masterCache = new Map();

/**
 * Композиція картинки в природній роздільності — залежить ЛИШЕ від ключа.
 *
 * @param {string} key
 * @returns {{key,name,size:number,palette:string[],pixels:Int16Array}}
 */
function generatePixelArtMaster(key) {
  const cached = masterCache.get(key);
  if (cached) return cached;

  const rng = createRng(`art:${key}`);
  const palette = [];
  const paletteIndex = new Map();
  const addColor = (hex) => {
    if (paletteIndex.has(hex)) return paletteIndex.get(hex);
    palette.push(hex);
    paletteIndex.set(hex, palette.length - 1);
    return palette.length - 1;
  };

  // Обидва жереби тягнемо до будь-яких обчислень від розміру — інакше
  // потік випадковості знову став би залежним від полотна.
  const useProcedural = rng.chance(0.25);
  const perSide = useProcedural ? 1 : rng.pickWeighted(COMPOSITION_WEIGHTS);
  const size = MASTER_TILE * perSide;
  const pixels = new Int16Array(size * size).fill(EMPTY);
  const names = [];

  if (useProcedural) {
    const pal = rng.pick(CREATURE_PALETTES);
    const idx = pal.map(addColor);
    const cells = generateCreature(rng, MASTER_TILE);
    for (let i = 0; i < cells.length; i++) {
      const v = cells[i];
      if (v === EMPTY) continue;
      pixels[i] = idx[v] ?? idx[0];
    }
    names.push('Істота');
  } else {
    const pool = rng.shuffle(SPRITES);
    let n = 0;
    for (let gy = 0; gy < perSide; gy++) {
      for (let gx = 0; gx < perSide; gx++) {
        const sprite = pool[n % pool.length];
        n++;
        const paletteMap = {};
        for (const ch of Object.keys(sprite.palette)) {
          paletteMap[ch] = addColor(sprite.palette[ch]);
        }
        blitSprite(sprite, pixels, size, gx * MASTER_TILE, gy * MASTER_TILE, 1, paletteMap);
        if (!names.includes(sprite.name)) names.push(sprite.name);
      }
    }
  }

  const master = { key, name: names.slice(0, 3).join(' · '), size, palette, pixels };
  // Ключів небагато (подія + її бонусні фігури), але кеш не має рости вічно.
  if (masterCache.size > 256) masterCache.clear();
  masterCache.set(key, master);
  return master;
}

/**
 * Пересемплювання nearest-neighbour зі взяттям центру клітинки.
 * Саме воно робить «ту саму картинку» на полотнах різного розміру.
 */
function resamplePixels(src, srcSize, dstSize) {
  if (srcSize === dstSize) return Int16Array.from(src);
  const out = new Int16Array(dstSize * dstSize).fill(EMPTY);
  for (let y = 0; y < dstSize; y++) {
    const sy = Math.min(srcSize - 1, Math.floor(((y + 0.5) * srcSize) / dstSize));
    for (let x = 0; x < dstSize; x++) {
      const sx = Math.min(srcSize - 1, Math.floor(((x + 0.5) * srcSize) / dstSize));
      out[y * dstSize + x] = src[sy * srcSize + sx];
    }
  }
  return out;
}

/**
 * Генерує кольорову pixel-art картинку заданого розміру.
 *
 * Палітра НЕ перебудовується під розмір: індекс кольору має означати те
 * саме на будь-якому полотні, інакше вибір кольору гравцем був би
 * несумісним між кланами. Тому при зменшенні якийсь колір може зникнути
 * з полотна, лишившись у палітрі — це свідомо.
 *
 * @param {string} key   детермінований ключ (наприклад "battle:2026-W31")
 * @param {object} opts  { size } — сторона квадратного полотна
 * @returns {{key,name,width,height,palette:string[],pixels:Int16Array,filledCount:number}}
 */
function generatePixelArt(key, opts = {}) {
  const size = Math.max(1, Math.round(opts.size || 32));
  const master = generatePixelArtMaster(key);
  const pixels = resamplePixels(master.pixels, master.size, size);

  let filledCount = 0;
  for (let i = 0; i < pixels.length; i++) if (pixels[i] !== EMPTY) filledCount++;

  return {
    key,
    name: master.name,
    width: size,
    height: size,
    palette: master.palette.slice(),
    pixels,
    filledCount,
  };
}

/**
 * Генерує СИЛУЕТ (маску 0/1) для "Щоденного виклику".
 *
 * Ключовий момент балансу: силует має бути в принципі викладним тими
 * кидками, які випали на цю добу. Тому викликач передає maxCells —
 * сумарну площу всіх кидків дня. Ми беремо лише ті спрайти, які
 * вміщаються в цей бюджет із запасом на неідеальне замощення.
 *
 * @param {string} key
 * @param {object} opts { size, maxCells, budgetRatio }
 * @returns {{key,name,spriteId,size,mask:Uint8Array,targetCells:number}}
 */
function generateSilhouette(key, opts = {}) {
  const size = opts.size || 16;
  const minFill = opts.minFill ?? 0.25;
  const maxFill = opts.maxFill ?? 0.7;
  // Ціль не має перевищувати ~88% бюджету, інакше 100% недосяжні
  // навіть за ідеальної гри, і режим перетворюється на фрустрацію.
  // Вікно складності. Ціль має бути відчутно меншою за бюджет площі
  // (замостити довільну фігуру прямокутниками без відходів неможливо),
  // але не настільки меншою, щоб головоломка розв'язувалась недбало.
  // 70–85% бюджету дає надлишок 118–143% — саме та зона, де потрібна
  // акуратність, але ідеал лишається досяжним.
  const upperRatio = opts.budgetRatio ?? 0.85;
  const lowerRatio = opts.minRatio ?? 0.7;
  const cellBudget = opts.maxCells ? Math.floor(opts.maxCells * upperRatio) : Infinity;
  const cellFloor = opts.maxCells ? Math.floor(opts.maxCells * lowerRatio) : 0;
  const exclude = new Set(opts.exclude || []);
  const rng = createRng(`silhouette:${key}`);

  const scaleFor = (sprite) => Math.max(1, Math.floor(size / Math.max(sprite.width, sprite.height)));
  const cellsFor = (sprite) => sprite.filled * scaleFor(sprite) * scaleFor(sprite);

  // Бюджет площі відсіює більшість готових спрайтів, тому половину діб
  // силует генерується процедурно. Це дає нескінченну різноманітність
  // і рівно ту "складну фігуру", яку цікаво замощувати.
  const wantProcedural = rng.chance(0.5);

  if (wantProcedural && Number.isFinite(cellBudget)) {
    const proc = buildProceduralSilhouette(key, size, cellBudget, cellFloor, exclude);
    if (proc) return proc;
  }

  const candidates = rng.shuffle(SPRITES);
  const fits = (s) => cellsFor(s) <= cellBudget && cellsFor(s) >= cellFloor;
  let chosen = null;

  for (const sprite of candidates) {
    if (exclude.has(sprite.id)) continue;
    if (sprite.fillRatio < minFill || sprite.fillRatio > maxFill) continue;
    if (!fits(sprite)) continue;
    chosen = sprite;
    break;
  }
  // Готовий спрайт у вікно не влучив — процедурна фігура підлаштується точніше.
  if (!chosen && Number.isFinite(cellBudget)) {
    const proc = buildProceduralSilhouette(key, size, cellBudget, cellFloor, exclude);
    if (proc) return proc;
  }
  // Останній рубіж: послаблюємо анти-повтор, потім нижню межу.
  if (!chosen) chosen = candidates.find((s) => fits(s)) || null;
  if (!chosen) chosen = candidates.find((s) => cellsFor(s) <= cellBudget) || null;
  if (!chosen) chosen = SPRITES.reduce((a, b) => (cellsFor(a) < cellsFor(b) ? a : b));

  const mask = new Uint8Array(size * size);
  const scale = Math.max(1, Math.floor(size / Math.max(chosen.width, chosen.height)));
  const drawW = chosen.width * scale;
  const drawH = chosen.height * scale;
  const ox = Math.floor((size - drawW) / 2);
  const oy = Math.floor((size - drawH) / 2);

  for (let y = 0; y < chosen.height; y++) {
    for (let x = 0; x < chosen.width; x++) {
      if (chosen.rows[y][x] === '.') continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const px = ox + x * scale + sx;
          const py = oy + y * scale + sy;
          if (px < 0 || px >= size || py < 0 || py >= size) continue;
          mask[py * size + px] = 1;
        }
      }
    }
  }

  let targetCells = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) targetCells++;

  return { key, name: chosen.name, spriteId: chosen.id, size, mask, targetCells };
}

const CREATURE_NAMES = [
  'Химера', 'Голем', 'Мурена', 'Скарабей', 'Вартовий', 'Друїд',
  'Мандрівник', 'Титан', 'Фенікс', 'Страж', 'Кракен', 'Сфінкс',
];

/**
 * Процедурний силует під заданий бюджет площі.
 *
 * Перебирає детерміновані варіації, доки фігура не влучить у вікно
 * [0.55, 1.0] бюджету: замала — нудно, забільша — недосяжна.
 * Повністю відтворювана, бо всі seed'и виводяться з key.
 */
function buildProceduralSilhouette(key, size, cellBudget, cellFloor, exclude) {
  const lowBound = Math.max(24, cellFloor);
  let best = null;

  for (let attempt = 0; attempt < 40; attempt++) {
    const rng = createRng(`creature:${key}:${attempt}`);
    const cells = generateCreature(rng, size);
    const mask = new Uint8Array(size * size);
    let filled = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] !== EMPTY) {
        mask[i] = 1;
        filled++;
      }
    }
    if (filled === 0) continue;

    const nameIdx = (hashOf(`${key}:${attempt}`) + attempt) % CREATURE_NAMES.length;
    const id = `proc-${CREATURE_NAMES[nameIdx]}`;
    if (exclude.has(id)) continue;

    if (filled <= cellBudget && filled >= lowBound) {
      return { key, name: CREATURE_NAMES[nameIdx], spriteId: id, size, mask, targetCells: filled };
    }
    // Тримаємо найкращого кандидата на випадок, якщо ідеал не знайдеться.
    if (filled <= cellBudget && (!best || filled > best.targetCells)) {
      best = { key, name: CREATURE_NAMES[nameIdx], spriteId: id, size, mask, targetCells: filled };
    }
  }
  return best;
}

function hashOf(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(h, 31) + str.charCodeAt(i)) >>> 0;
  return h;
}

/** Друк у консоль для візуальної перевірки спрайтів. */
function debugRender(pixelsOrMask, width, isMask = false) {
  const lines = [];
  const height = pixelsOrMask.length / width;
  for (let y = 0; y < height; y++) {
    let line = '';
    for (let x = 0; x < width; x++) {
      const v = pixelsOrMask[y * width + x];
      if (isMask) line += v ? '██' : '··';
      else line += v === EMPTY ? '··' : String(v % 10).repeat(2);
    }
    lines.push(line);
  }
  return lines.join('\n');
}

module.exports = {
  EMPTY,
  SPRITES,
  MASTER_TILE,
  generatePixelArt,
  generatePixelArtMaster,
  resamplePixels,
  generateSilhouette,
  generateCreature,
  debugRender,
};
