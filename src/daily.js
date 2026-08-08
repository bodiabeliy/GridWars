'use strict';
/**
 * ЩОДЕННИЙ ВИКЛИК — головний режим гри.
 *
 * Ідея: прибрати з гри везіння. Усі гравці світу отримують на добу
 * ідентичні умови — те саме поле, ті самі бонусні клітинки, ту саму
 * послідовність із 10 кидків. Більше того, послідовність відома НАПЕРЕД:
 * гравець бачить усі 10 кидків до першого ходу.
 *
 * Наслідок: перемагає не той, кому пощастило, а той, хто краще спланував.
 * Це вже не гра на удачу, а головоломка на замощення з обмеженим ресурсом.
 *
 * Ціль — pixel-art силует. Треба накрити його прямокутниками з кидків,
 * збираючи бонуси й обходячи міни.
 *
 * ── ОБРІЗАННЯ ───────────────────────────────────────────────────
 * Прямокутник лягає на поле ЛИШЕ тією частиною, що влучила в силует.
 * Усе, що вилізло за контур, не малюється й не існує: фігура завжди
 * лишається чистою, а гравець платить не за неохайність, а за марно
 * витрачену площу кидка.
 *
 * ── ВЕРИФІКАЦІЯ ─────────────────────────────────────────────────
 * Клієнту не можна вірити. Сервер приймає лише список ходів
 * (індекс кидка, позиція, орієнтація) і ПЕРЕГРАВАЄ їх у себе:
 * перевіряє легальність кожного, рахує підсумок сам. Надіслати
 * готовий рахунок неможливо.
 */

const store = require('./store');
const profiles = require('./profiles');
const clans = require('./clans');
const { createRng, utcDayKey } = require('./rng');
const { generateSilhouette } = require('./pixelArt');
const { canPlaceSolo } = require('./gameCore');

const GRID = 16;          // однаковий розмір поля для всіх
const ROUNDS = 10;        // однакова кількість кидків
const CELL_EMPTY = -1;
const CELL_FILLED = 1;

const ZONE_NONE = 0;
const ZONE_MINE = 1;
const ZONE_BLOCK = 2;

// ── Ваги підрахунку. Винесені в одне місце, щоб баланс можна було
//    крутити, не вишукуючи магічні числа по коду.
const SCORE = {
  perCovered: 100,      // клітинка силуету, яку накрили
  // Ціна обрізаної клітинки — спадкоємиця старого perOverflow (−45).
  // Раніше зайва клітинка і псувала картинку, і коштувала −45, тоді як
  // +5 за площу нараховувались усе одно: чисті −40. Тепер вона нічого не
  // псує, лише марнує кидок, тож коштує рівно вдвічі менше: −25 + 5 = −20.
  // Зовсім безкоштовним обрізання робити не можна — інакше найкращою
  // стратегією стало б жбурляти найбільші прямокутники навмання.
  perClipped: -25,
  perBlock: 150,        // зібрана бонусна зона
  perMine: -200,        // підрив на міні
  perRollArea: 5,       // за площу використаного кидка (штовхає використовувати великі)
  completionCurve: 1200,// множник на частку покриття
  perfectBonus: 2500,   // ідеальне замощення силуету
  skipPenalty: -30,     // за кожен невикористаний кидок
};

// ═══════════════════════════════════════════════════════════════
// ГЕНЕРАЦІЯ ГОЛОВОЛОМКИ ДНЯ
// ═══════════════════════════════════════════════════════════════

/**
 * Кидки дня зміщені до більших значень.
 *
 * Чому не рівномірно 1..6: щоденний виклик — curated-головоломка,
 * а не випадкова гра. За рівномірного розподілу середній бюджет
 * площі ~122 клітинки, і більшість силуетів фізично неможливо
 * накрити. Зі зміщенням бюджет ~165–175 — силует стає досяжним,
 * але потребує акуратного замощення.
 */
const FACE_WEIGHTS = [[1, 1], [2, 2], [3, 3], [4, 4], [5, 4], [6, 4]];

function generateRolls(rng) {
  const rolls = [];
  for (let i = 0; i < ROUNDS; i++) {
    rolls.push([rng.pickWeighted(FACE_WEIGHTS), rng.pickWeighted(FACE_WEIGHTS)]);
  }
  return rolls;
}

/**
 * Бонусні зони розкидаються з урахуванням силуету:
 * блоки — переважно ВСЕРЕДИНІ контуру (нагорода за точне замощення),
 * міни — теж усередині (пастка, яку треба обійти прямокутником).
 * Це робить розташування осмисленим, а не просто шумом.
 */
function generateZones(rng, mask, size) {
  const zones = new Int8Array(size * size).fill(ZONE_NONE);
  const inside = [];
  const outside = [];
  for (let i = 0; i < mask.length; i++) (mask[i] ? inside : outside).push(i);

  const mineCount = Math.max(3, Math.round(inside.length * 0.045));
  const blockCount = Math.max(2, Math.round(inside.length * 0.03));

  const shuffledIn = rng.shuffle(inside);
  let cursor = 0;
  for (let i = 0; i < mineCount && cursor < shuffledIn.length; i++) {
    zones[shuffledIn[cursor++]] = ZONE_MINE;
  }
  for (let i = 0; i < blockCount && cursor < shuffledIn.length; i++) {
    zones[shuffledIn[cursor++]] = ZONE_BLOCK;
  }
  return zones;
}

const puzzleCache = new Map();

/** Ключ доби, зсунутий на n днів назад. */
function shiftDayKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + deltaDays * 86400000).toISOString().slice(0, 10);
}

/**
 * Головоломка конкретної доби. Чисто детермінована функція від dateKey.
 *
 * @param {string} dateKey 'YYYY-MM-DD'
 * @param {number} depth   службовий — обмежує рекурсію анти-повтору
 */
function getPuzzle(dateKey = utcDayKey(), depth = 0) {
  if (puzzleCache.has(dateKey)) return puzzleCache.get(dateKey);

  const rng = createRng(`daily:${dateKey}`);
  const rolls = generateRolls(rng);
  const budget = rolls.reduce((s, [a, b]) => s + a * b, 0);

  // Адміністратор міг підмінити фігуру власною — конвертованою з фото.
  // Кидки й бонусні зони лишаються детермінованими від дати, тож умови
  // для всіх гравців світу однакові так само, як і для згенерованої.
  const custom = loadCustomSilhouette(dateKey);
  if (custom) {
    const mask = Uint8Array.from(custom.mask);
    const zones = generateZones(rng, mask, custom.size);
    const puzzle = {
      dateKey,
      size: custom.size,
      rounds: ROUNDS,
      rolls,
      budget,
      mask,
      zones,
      targetCells: custom.targetCells,
      artName: custom.name,
      spriteId: `custom:${dateKey}`,
      isCustom: true,
      maxScore: estimateMaxScore(custom.targetCells, budget),
    };
    puzzleCache.set(dateKey, puzzle);
    return puzzle;
  }

  // Анти-повтор: три попередні доби не мають повторювати фігуру.
  // Рекурсія обмежена глибиною, щоб не розгортати всю історію.
  const exclude = [];
  if (depth < 3) {
    for (let back = 1; back <= 3 - depth; back++) {
      try {
        const prev = getPuzzle(shiftDayKey(dateKey, -back), depth + back);
        if (prev?.spriteId) exclude.push(prev.spriteId);
      } catch { /* межа рекурсії — ігноруємо */ }
    }
  }

  const silhouette = generateSilhouette(dateKey, { size: GRID, maxCells: budget, exclude });
  const zones = generateZones(rng, silhouette.mask, GRID);

  const puzzle = {
    dateKey,
    size: GRID,
    rounds: ROUNDS,
    rolls,
    budget,
    mask: silhouette.mask,
    zones,
    targetCells: silhouette.targetCells,
    artName: silhouette.name,
    spriteId: silhouette.spriteId,
    maxScore: estimateMaxScore(silhouette.targetCells, budget),
  };
  puzzleCache.set(dateKey, puzzle);
  return puzzle;
}

/**
 * Сумарна площа кидків доби.
 * Винесено окремо, бо адмінка перевіряє нею власну фігуру ще до того,
 * як головоломку взагалі побудовано.
 */
function rollBudgetFor(dateKey = utcDayKey()) {
  const rng = createRng(`daily:${dateKey}`);
  return generateRolls(rng).reduce((s, [a, b]) => s + a * b, 0);
}

/** Скидає кеш доби — після підміни або зняття власної фігури. */
function invalidate(dateKey) {
  if (dateKey) puzzleCache.delete(dateKey);
  else puzzleCache.clear();
}

/**
 * Читає власний силует із бази. Ліниве підключення admin.js розриває
 * цикл: admin потребує daily для перевірки бюджету, daily — admin
 * для читання підміни.
 */
function loadCustomSilhouette(dateKey) {
  try {
    const entry = require('./admin').getCustomDaily(dateKey);
    if (!entry || !Array.isArray(entry.mask)) return null;
    return entry;
  } catch {
    return null;
  }
}

/**
 * Теоретична стеля — щоб показувати гравцю відсоток від ідеалу.
 * В ідеалі жодна клітинка не обрізається, тому доданка за обрізане тут
 * немає: формула лишається такою ж, як була до правила обрізання.
 */
function estimateMaxScore(targetCells, budget) {
  return (
    targetCells * SCORE.perCovered +
    budget * SCORE.perRollArea +
    SCORE.completionCurve +
    SCORE.perfectBonus
  );
}

/** Серіалізація для клієнта — типізовані масиви в звичайні. */
function publicPuzzle(dateKey = utcDayKey()) {
  const p = getPuzzle(dateKey);
  return {
    dateKey: p.dateKey,
    size: p.size,
    rounds: p.rounds,
    rolls: p.rolls,
    budget: p.budget,
    mask: Array.from(p.mask),
    zones: Array.from(p.zones),
    targetCells: p.targetCells,
    artName: p.artName,
    isCustom: !!p.isCustom,
    maxScore: p.maxScore,
    resetsAt: nextResetMs(p.dateKey),
  };
}

/** Опівніч UTC наступної доби — клієнт малює з цього таймер до оновлення. */
function nextResetMs(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Date.UTC(y, m - 1, d) + 86400000;
}

// ═══════════════════════════════════════════════════════════════
// ПЕРЕГРАВАННЯ ТА ПІДРАХУНОК
// ═══════════════════════════════════════════════════════════════

/**
 * Переграє список ходів на сервері й повертає перевірений результат.
 *
 * Легальність ходу після появи обрізання:
 *   1) прямокутник цілком у межах поля;
 *   2) його обрізана частина не накладається на вже викладене;
 *   3) він накриває хоча б одну клітинку силуету.
 *
 * Пункти 1–2 повністю покриває canPlaceSolo, хоч вона й нічого не знає
 * про силует: у сітку тепер потрапляють ЛИШЕ клітинки силуету, тому
 * перевірка накладання по всьому прямокутнику тотожна перевірці по його
 * обрізаній частині. Пункт 3 — тут, нижче.
 *
 * @param {object} puzzle
 * @param {Array<{roll:number,r:number,c:number,rot:boolean}>} moves
 * @returns {{ok:boolean,error?:string,score?:number,breakdown?:object,grid?:Int8Array}}
 */
function replay(puzzle, moves) {
  if (!Array.isArray(moves)) return { ok: false, error: 'Некоректний формат ходів' };
  if (moves.length > puzzle.rounds) return { ok: false, error: 'Забагато ходів' };

  const { size, mask, zones, rolls } = puzzle;
  const grid = new Int8Array(size * size).fill(CELL_EMPTY);

  let covered = 0;
  let clipped = 0;
  let blocks = 0;
  let mines = 0;
  let usedArea = 0;
  const usedRolls = new Set();
  const placements = [];

  for (const move of moves) {
    const rollIdx = Number(move.roll);
    if (!Number.isInteger(rollIdx) || rollIdx < 0 || rollIdx >= rolls.length) {
      return { ok: false, error: `Невідомий індекс кидка: ${move.roll}` };
    }
    if (usedRolls.has(rollIdx)) {
      return { ok: false, error: `Кидок ${rollIdx + 1} використано двічі` };
    }

    const [d1, d2] = rolls[rollIdx];
    const w = move.rot ? d1 : d2;
    const h = move.rot ? d2 : d1;
    const r = Number(move.r);
    const c = Number(move.c);

    if (!canPlaceSolo(grid, size, r, c, w, h)) {
      return { ok: false, error: `Хід ${rollIdx + 1}: недопустима позиція` };
    }

    // Спершу розділяємо прямокутник на те, що лягає, і те, що зникає, —
    // і лише потім чіпаємо сітку: хід, який нічого не накриває, має бути
    // відхилений цілком, а не залишити по собі половину змін.
    const landing = [];
    let lost = 0;
    for (let dr = 0; dr < h; dr++) {
      for (let dc = 0; dc < w; dc++) {
        const idx = (r + dr) * size + (c + dc);
        if (mask[idx]) landing.push(idx);
        else lost++;
      }
    }

    // Прямокутник повністю за контуром обрізався б до нуля. Це не просто
    // безглуздий хід: він дозволяв би «спалити» кидок замість пропуску й
    // уникнути skipPenalty задарма. Тому — заборонено.
    if (!landing.length) {
      return { ok: false, error: `Хід ${rollIdx + 1}: прямокутник не влучає в силует` };
    }

    usedRolls.add(rollIdx);
    usedArea += w * h;
    clipped += lost;

    for (const idx of landing) {
      grid[idx] = CELL_FILLED;
      covered++;
      if (zones[idx] === ZONE_MINE) mines++;
      if (zones[idx] === ZONE_BLOCK) blocks++;
    }
    placements.push({ roll: rollIdx, r, c, w, h });
  }

  const skipped = puzzle.rounds - usedRolls.size;
  const coverage = puzzle.targetCells ? covered / puzzle.targetCells : 0;
  // «Ідеально» означає те саме, що й до обрізання: силует накрито повністю
  // й жодна клітинка кидків не пропала дарма. Змінилася лише назва
  // лічильника — колишній overflow тепер зветься clipped.
  const perfect = covered === puzzle.targetCells && clipped === 0;

  const breakdown = {
    covered,
    clipped,
    blocks,
    mines,
    usedArea,   // сумарна площа кидків, які пішли в хід, разом з обрізаним
    skipped,
    coverage: Math.round(coverage * 1000) / 1000,
    perfect,
    targetCells: puzzle.targetCells,
    parts: {
      coveredPts: covered * SCORE.perCovered,
      clippedPts: clipped * SCORE.perClipped,
      blockPts: blocks * SCORE.perBlock,
      minePts: mines * SCORE.perMine,
      rollPts: usedArea * SCORE.perRollArea,
      completionPts: Math.round(coverage * SCORE.completionCurve),
      perfectPts: perfect ? SCORE.perfectBonus : 0,
      skipPts: skipped * SCORE.skipPenalty,
    },
  };

  const score = Math.max(0, Object.values(breakdown.parts).reduce((a, b) => a + b, 0));

  return { ok: true, score, breakdown, grid, placements };
}

// ═══════════════════════════════════════════════════════════════
// НАДСИЛАННЯ РЕЗУЛЬТАТУ
// ═══════════════════════════════════════════════════════════════

/**
 * Зараховується найкраща спроба доби. Повторне надсилання дозволене лише
 * якщо результат кращий — інакше гравець просто бачить свій попередній.
 */
function submit(profileId, dateKey, moves) {
  const db = store.get();
  const today = utcDayKey();
  if (dateKey !== today) {
    return { error: 'Приймаються результати лише за поточну добу' };
  }

  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };

  const puzzle = getPuzzle(dateKey);
  const result = replay(puzzle, moves);
  if (!result.ok) return { error: result.error };

  if (!db.daily[dateKey]) db.daily[dateKey] = { entries: {} };
  const day = db.daily[dateKey];
  const previous = day.entries[profileId];
  const isFirst = !previous;
  const improved = !previous || result.score > previous.score;

  if (improved) {
    day.entries[profileId] = {
      profileId,
      name: profile.name,
      clanId: profile.clanId || null,
      score: result.score,
      breakdown: result.breakdown,
      moves: result.placements,   // зберігаємо для повтору й перевірки
      at: Date.now(),
      attempts: (previous?.attempts || 0) + 1,
    };
  } else {
    previous.attempts = (previous.attempts || 0) + 1;
  }

  // Стрік — одразу, а от рейтингові очки нараховуються НЕ тут.
  //
  // Місце в таблиці відоме лише після закриття доби: той, хто зіграв
  // уранці, не знає, скільки людей обійдуть його до півночі. Тому RP
  // видає rankings.closeDay(), а клієнт до того бачить попередню оцінку.
  if (isFirst) {
    profiles.registerDailyPlay(profileId, result.score);
  }

  store.save();

  return {
    ok: true,
    improved,
    isFirst,
    score: result.score,
    breakdown: result.breakdown,
    best: day.entries[profileId].score,
    leaderboard: leaderboard(dateKey, { around: profileId }),
  };
}

// ═══════════════════════════════════════════════════════════════
// ТАБЛИЦЯ ЛІДЕРІВ
// ═══════════════════════════════════════════════════════════════
function leaderboard(dateKey = utcDayKey(), { limit = 100, around = null } = {}) {
  const db = store.get();
  const day = db.daily[dateKey];
  if (!day) return { dateKey, total: 0, top: [], you: null };

  const sorted = Object.values(day.entries).sort(
    (a, b) => b.score - a.score || a.at - b.at
  );

  const row = (e, i) => {
    const clan = e.clanId ? clans.getById(e.clanId) : null;
    return {
      rank: i + 1,
      profileId: e.profileId,
      name: e.name,
      score: e.score,
      // Записи в базі переживають зміни правил, тому читаємо м'яко:
      // у старих спробах розклад має інший набір полів.
      coverage: e.breakdown?.coverage ?? 0,
      perfect: !!e.breakdown?.perfect,
      clanTag: clan ? clan.tag : null,
      // Обличчя клану — аватарка; емодзі лишається в подачі під майбутні
      // реакції, але таблиця вже малює саме значок.
      clanAvatar: clan ? clans.avatarFor(clan) : null,
      clanEmoji: clan ? clan.emoji : null,
    };
  };

  const top = sorted.slice(0, limit).map(row);

  let you = null;
  if (around) {
    const idx = sorted.findIndex((e) => e.profileId === around);
    if (idx >= 0) {
      you = {
        ...row(sorted[idx], idx),
        percentile: Math.round(((sorted.length - idx) / sorted.length) * 100),
        total: sorted.length,
      };
    }
  }

  return { dateKey, total: sorted.length, top, you };
}

/** Повтор чужого рішення — навчальна цінність: подивитись, як грав лідер. */
function getSolution(dateKey, profileId) {
  const db = store.get();
  const entry = db.daily[dateKey]?.entries?.[profileId];
  if (!entry) return null;
  return {
    dateKey,
    name: entry.name,
    score: entry.score,
    breakdown: entry.breakdown,
    moves: entry.moves,
  };
}

module.exports = {
  GRID,
  ROUNDS,
  SCORE,
  ZONE_NONE,
  ZONE_MINE,
  ZONE_BLOCK,
  getPuzzle,
  rollBudgetFor,
  invalidate,
  publicPuzzle,
  replay,
  submit,
  leaderboard,
  getSolution,
};
