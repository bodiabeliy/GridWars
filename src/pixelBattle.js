'use strict';
/**
 * PIXEL ART BATTLE — клановий режим.
 *
 * Раз на добу/тиждень/місяць гра генерує кольорову pixel-art картинку.
 * Кожен клан отримує власне порожнє полотно того ж розміру й відтворює
 * оригінал: гравець кидає кубики, отримує прямокутник, обирає колір
 * із палітри цілі й малює. Перемагає клан, який відтворив точніше й швидше.
 *
 * ── ПРО ЧЕСНІСТЬ ДО МАЛИХ КЛАНІВ ────────────────────────────────
 * Якщо рахувати саму лише швидкість, клан на 200 людей завжди обійде
 * клан на 20 — не тому що кращий, а тому що більший. Тому підсумковий
 * бал складається з пʼяти незалежних складових, і три з них
 * навмисно нормалізовані на розмір складу:
 *
 *   ТОЧНІСТЬ    — скільки пікселів збіглося з оригіналом
 *   ЧИСТОТА     — частка корисних пікселів серед намальованих
 *                 (великий неорганізований клан мажe одне поверх одного)
 *   АКТИВНІСТЬ  — частка складу, що реально взяла участь
 *                 (мобілізувати 20 з 20 легше, ніж 200 з 200)
 *   ВІДДАЧА     — частка ВЛАСНОЇ картинки на одного учасника
 *                 (саме частка, а не сирі пікселі: полотно тепер
 *                  росте зі складом, тож сирий показник давав би
 *                  великому клану перевагу просто за розмір)
 *   ШВИДКІСТЬ   — лише для тих, хто завершив на 100%
 *
 * Малий, але злагоджений клан виграє за АКТИВНІСТЮ, ЧИСТОТОЮ та ВІДДАЧЕЮ,
 * навіть якщо велетень завершив раніше.
 *
 * ── ПРО РОЗМІР ПОЛОТНА ──────────────────────────────────────────
 * Полотно НЕ однакове для всіх: воно росте зі складом клану за тим
 * самим принципом, що й «Щоденний виклик» — головоломка міряється
 * доступним ресурсом. Клан на 200 людей і клан на 4 отримують ту саму
 * картинку, але у власній роздільності, тож обидва мають шанс дійти
 * до 100%. Точність і чистота — частки, тому лишаються порівнюваними.
 *
 * ── ПРО ДРУГУ ФІГУРУ ────────────────────────────────────────────
 * Після 70% точності клан може відкрити другу картинку. Вона НЕ дає
 * балів у таблицю (інакше ми б знову винагородили розмір), а платить
 * особистими RP кожному, хто над нею працював.
 */

const { randomUUID } = require('crypto');
const store = require('./store');
const profiles = require('./profiles');
const clans = require('./clans');
const rating = require('./rating');
const rankings = require('./rankings');
const { generatePixelArt, resamplePixels } = require('./pixelArt');
const { utcDayKey, utcWeekKey, utcMonthKey } = require('./rng');

const EMPTY = -1;

/**
 * ── Періоди подій.
 *
 * `size` лишився ДОВІДКОВИМ розміром періоду: від нього рахує адмінка,
 * коли підмінює картинку, і на нього спираються старі записи в базі.
 * Фактичне полотно клану рахує computeBoardSize() від складу.
 *
 * `rollLimitPerDay` — стеля кидків на гравця за добу UTC:
 *   денна   80 — подія живе одну добу, картинку треба встигнути закрити;
 *   тижнева 40 — 280 кидків на руки за подію, вистачає з запасом;
 *   місячна 25 — той самий денний ліміт, що й у тижневій, дав би одному
 *                гравцеві 1200 кидків за подію й перетворив клановий
 *                режим на соло-гру одного відданого маніяка.
 * Стеля не мусить бути «комфортною межею» — вона відрізає лише тих, хто
 * клікає безперервно: типовий гравець витрачає її четвертину.
 *
 * `activeDays` — скільки діб події гравці реально грають (не 7 із 7 і
 * тим паче не 30 із 30). Потрібно лише для оцінки бюджету полотна.
 */
const PERIODS = {
  daily: {
    id: 'daily',
    label: 'Денна',
    size: 24,
    durationMs: 86400000,
    cooldownMs: 3000,
    rollLimitPerDay: 80,
    activeDays: 1,
    minSize: 16,
    maxSize: 40,
  },
  weekly: {
    id: 'weekly',
    label: 'Тижнева',
    size: 32,
    durationMs: 7 * 86400000,
    cooldownMs: 4000,
    rollLimitPerDay: 40,
    activeDays: 3,
    minSize: 16,
    maxSize: 56,
  },
  monthly: {
    id: 'monthly',
    label: 'Місячна',
    size: 48,
    durationMs: 30 * 86400000,
    cooldownMs: 5000,
    rollLimitPerDay: 25,
    activeDays: 6,
    minSize: 20,
    maxSize: 64,
  },
};

// ── Константи бюджету полотна (див. computeBoardSize).
const DICE_AVG_AREA = 12.25;      // середня площа кидка: 3.5 × 3.5
const FILL_FACTOR = 3;            // скільки фарби йде на одну клітинку результату
const EXPECTED_ACTIVITY = 0.1;    // 0.4 явки × 0.25 витраченої стелі кидків
const SIZE_STEP = 4;              // драбина розмірів, щоб не плодити картинку на кожне число

// ── Друга фігура.
const BONUS_UNLOCK_ACCURACY = 0.7; // поріг точності, за яким відкривається вибір
const BONUS_OPTION_COUNT = 3;      // менше — нема вибору, більше — параліч вибору
const STAGE2_BONUS_RP = 40;        // база особистої нагороди, множиться на вагу періоду

/**
 * Економіка кидків. Каркас уже є, вітрини ще немає: клієнт бачить лише
 * прапорець, без цін, балансів і точок входу — інакше гравці почнуть
 * планувати покупки, яких ми ще не продаємо.
 */
const ECONOMY = { enabled: false, status: 'in_development' };

// Прайс навмисно НЕ експортується: поки економіка вимкнена, він не має
// витекти в жодну відповідь. Живе тут, щоб було що вмикати.
const ROLL_PACKS = [
  { id: 'pack-5', rolls: 5, price: 50, currency: 'coins' },
  { id: 'pack-20', rolls: 20, price: 180, currency: 'coins' },
];

// ── Ваги підсумкового балу (максимум 12000).
const WEIGHTS = {
  accuracy: 5000,
  purity: 1500,
  activity: 2500,
  efficiency: 1500,
  speed: 1500,
};

// ── Нагороди. Місце ВАЖЛИВЕ, але не єдине: клан, який чесно довів
//    роботу до 100%, отримує базову винагороду незалежно від місця.
//    Інакше один сильний клан домінує, а решта не бачить сенсу грати.
const REWARDS = {
  completion: { rating: 250, label: '100% завершення' },
  participation: { threshold: 0.5, rating: 100, label: 'Активність 50%+' },
  top10: { rating: 500, label: 'ТОП-10' },
  podium: [
    { rating: 2500, cosmetic: 'banner-gold', label: '1 місце' },
    { rating: 1000, cosmetic: 'emblem-silver', label: '2 місце' },
    { rating: 500, cosmetic: 'frame-bronze', label: '3 місце' },
  ],
};

const COSMETICS = {
  'banner-gold': { id: 'banner-gold', name: 'Золотий банер клану', icon: '🏆', type: 'banner' },
  'emblem-silver': { id: 'emblem-silver', name: 'Срібна емблема', icon: '🥈', type: 'emblem' },
  'frame-bronze': { id: 'frame-bronze', name: 'Бронзова рамка профілю', icon: '🥉', type: 'frame' },
};

const MAX_LOG = 20000; // межа журналу — таймлапс і диск мають лишатись адекватними

// ═══════════════════════════════════════════════════════════════
// ЖИТТЄВИЙ ЦИКЛ ПОДІЇ
// ═══════════════════════════════════════════════════════════════

function periodKey(periodId, date = new Date()) {
  if (periodId === 'daily') return utcDayKey(date);
  if (periodId === 'weekly') return utcWeekKey(date);
  return utcMonthKey(date);
}

function eventIdFor(periodId, date = new Date()) {
  return `${periodId}:${periodKey(periodId, date)}`;
}

function periodBounds(periodId, date = new Date()) {
  const d = new Date(date);
  if (periodId === 'daily') {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { startsAt: start, endsAt: start + 86400000 };
  }
  if (periodId === 'weekly') {
    const day = d.getUTCDay() || 7;
    const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - (day - 1) * 86400000;
    return { startsAt: monday, endsAt: monday + 7 * 86400000 };
  }
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { startsAt: start, endsAt: end };
}

/** Кеш цілей у пам'яті — картинка детермінована, тримати її в БД нема сенсу. */
const targetCache = new Map();

/**
 * Ціль події у заданій роздільності.
 *
 * Кеш ключується парою (ключ картинки, розмір): клани грають на полотнах
 * різного розміру, але картинка одна — pixelArt пересемплює її з майстра.
 *
 * @param {string} key  id події або ключ бонусної фігури
 * @param {number} size сторона полотна
 */
function getTarget(key, size) {
  const side = Math.max(1, Math.round(Number(size) || store.get().events[key]?.size || 32));
  const cacheKey = `${key}:${side}`;
  if (targetCache.has(cacheKey)) return targetCache.get(cacheKey);

  // Адміністратор міг завантажити власну картинку замість згенерованої.
  // Її теж пересемплюємо: полотна кланів різні, а картинка має лишатись та сама.
  const custom = loadCustomTarget(key);
  if (custom && Array.isArray(custom.pixels) && custom.size > 0) {
    const pixels = custom.size === side
      ? Int16Array.from(custom.pixels)
      : resamplePixels(Int16Array.from(custom.pixels), custom.size, side);
    let filledCount = 0;
    for (let i = 0; i < pixels.length; i++) if (pixels[i] !== EMPTY) filledCount++;
    const art = {
      key,
      name: custom.name,
      width: side,
      height: side,
      palette: custom.palette,
      pixels,
      filledCount,
      isCustom: true,
    };
    targetCache.set(cacheKey, art);
    return art;
  }

  const art = generatePixelArt(key, { size: side });
  targetCache.set(cacheKey, art);
  return art;
}

/** Ключ бонусної картинки. Виводиться з події, тому в усіх кланів однаковий. */
function bonusArtKey(eventId, index) {
  return `${eventId}#bonus${index}`;
}

/** Ліниве підключення розриває цикл admin ↔ pixelBattle. */
function loadCustomTarget(eventId) {
  try {
    const entry = require('./admin').getCustomBattle(eventId);
    return entry && Array.isArray(entry.pixels) ? entry : null;
  } catch {
    return null;
  }
}

/** Скидає кеш цілі — після підміни або зняття власної картинки. */
function invalidateTarget(eventId) {
  if (!eventId) {
    targetCache.clear();
    return;
  }
  // Одна подія живе в кеші стількома записами, скільки різних полотен —
  // тому чистимо за префіксом, а не за точним ключем.
  for (const key of targetCache.keys()) {
    if (key === eventId || key.startsWith(`${eventId}:`) || key.startsWith(`${eventId}#`)) {
      targetCache.delete(key);
    }
  }
}

/**
 * Розмір полотна клану за принципом «Щоденного виклику»: головоломка
 * міряється доступним ресурсом, а не береться зі стелі.
 *
 *   бюджет = склад × ліміт кидків × середня площа кидка × активні доби × явка
 *   сторона = clamp(round(sqrt(бюджет / FILL_FACTOR)), min, max)
 *
 * FILL_FACTOR = 3, бо одна клітинка результату коштує приблизно три
 * клітинки фарби: прямокутники накладаються, помилковий колір
 * перемальовується, частина фарби неминуче лягає повз ціль.
 *
 * EXPECTED_ACTIVITY = 0.1 — це не «десята частина клану грає», а частка
 * теоретичної стелі, яка реально витрачається: приблизно 40% складу
 * виходить малювати і кожен витрачає близько чверті своєї денної норми.
 *
 * Сторона снапиться на драбину з кроком 4: інакше кожен клан отримував би
 * власну унікальну роздільність картинки й кеш цілей ріс би без потреби.
 */
function computeBoardSize(periodId, roster) {
  const period = PERIODS[periodId] || PERIODS.weekly;
  const members = Math.max(1, Math.floor(Number(roster) || 1));
  const budget = members * period.rollLimitPerDay * DICE_AVG_AREA * period.activeDays * EXPECTED_ACTIVITY;
  const raw = Math.sqrt(budget / FILL_FACTOR);
  const snapped = Math.max(SIZE_STEP, Math.round(raw / SIZE_STEP) * SIZE_STEP);
  return Math.min(period.maxSize, Math.max(period.minSize, snapped));
}

/**
 * Поточна подія періоду. Створюється лінива при першому зверненні,
 * попередні автоматично закриваються й нагороджуються.
 */
function getCurrentEvent(periodId = 'weekly') {
  const period = PERIODS[periodId];
  if (!period) return null;

  const db = store.get();
  const id = eventIdFor(periodId);
  let event = db.events[id];

  if (!event) {
    const { startsAt, endsAt } = periodBounds(periodId);
    event = {
      id,
      periodId,
      periodKey: periodKey(periodId),
      size: period.size,
      // Ліміт кидків фіксується НА СТВОРЕННІ події: зміна дефолту в коді
      // не має заднім числом переписувати правила події, що вже йде.
      rollLimitPerDay: period.rollLimitPerDay,
      bonusOptions: buildBonusOptions(id),
      startsAt,
      endsAt,
      status: 'active',
      boards: {},      // clanId -> дошка клану
      finishedAt: null,
    };
    db.events[id] = event;
    store.save();
  } else {
    ensureEvent(event);
  }

  // Побічний ефект, але дешевий і надійний: закриваємо все прострочене.
  finalizeExpired();
  return event;
}

/** Кандидати на другу фігуру. Виводяться з id події, тож у всіх кланів однакові. */
function buildBonusOptions(eventId) {
  const options = [];
  for (let i = 1; i <= BONUS_OPTION_COUNT; i++) {
    const artKey = bonusArtKey(eventId, i);
    options.push({ artKey, name: generatePixelArt(artKey, { size: 16 }).name });
  }
  return options;
}

/**
 * Дописує поля, яких не було в старих записах бази.
 * Події, створені до появи лімітів і другої фігури, мають лишитись живими.
 */
function ensureEvent(event) {
  if (!event) return event;
  const period = PERIODS[event.periodId] || PERIODS.weekly;
  if (!event.size) event.size = period.size;
  if (!Number.isFinite(event.rollLimitPerDay)) event.rollLimitPerDay = period.rollLimitPerDay;
  if (!Array.isArray(event.bonusOptions) || !event.bonusOptions.length) {
    event.bonusOptions = buildBonusOptions(event.id);
  }
  if (!event.boards) event.boards = {};
  // Облік кидків живе на ПОДІЇ, а не на дошці клану.
  //
  // Спершу він лежав на дошці — і це давало безкоштовну лазівку: вийшов
  // із клану, зайшов в інший, отримав дошку без історії й повний денний
  // ліміт наново. За умовою ліміт «індивідуальний для кожної події», тобто
  // належить парі (гравець, подія), і зміна клану його не стосується.
  if (!event.rollUsage) event.rollUsage = {};
  if (!event.rollBonus) event.rollBonus = {};
  return event;
}

/**
 * Переносить облік кидків зі старої дошки на подію.
 *
 * Дошки, збережені до переїзду, тримають лічильники в себе. Складаємо їх
 * із подієвими, а не замінюємо: інакше перше ж оновлення подарувало б
 * усім, хто вже грав сьогодні, повний ліміт наново.
 */
function absorbBoardRollLedger(event, board) {
  if (!event) return;
  for (const field of ['rollUsage', 'rollBonus']) {
    const legacy = board[field];
    if (!legacy || !Object.keys(legacy).length) continue;
    if (!event[field]) event[field] = {};
    for (const [profileId, byDay] of Object.entries(legacy)) {
      if (!event[field][profileId]) event[field][profileId] = {};
      for (const [day, n] of Object.entries(byDay)) {
        event[field][profileId][day] = (event[field][profileId][day] || 0) + n;
      }
    }
    board[field] = {};
  }
}

/** Закриває всі активні події, час яких минув. Викликається за запитом і за таймером. */
function finalizeExpired() {
  const db = store.get();
  const now = Date.now();
  for (const event of Object.values(db.events)) {
    if (event.status === 'active' && now >= event.endsAt) {
      finalize(event.id);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// ДОШКА КЛАНУ
// ═══════════════════════════════════════════════════════════════

function getBoard(event, clanId, { create = false } = {}) {
  ensureEvent(event);
  let board = event.boards[clanId];
  if (!board && create) {
    const clan = clans.getById(clanId);
    const roster = clan ? clan.members.length : 1;
    // Полотно фіксується НА СТАРТІ участі з тієї ж причини, що й склад:
    // інакше клан зменшив би собі роботу, викинувши людей посеред події.
    const size = computeBoardSize(event.periodId, roster);
    board = {
      clanId,
      rosterAtStart: roster,
      size,
      canvas: new Array(size * size).fill(EMPTY),
      log: [],
      contributors: {},   // profileId -> { placements, correctDelta, firstAt, lastAt }
      rollUsage: {},      // profileId -> { 'YYYY-MM-DD': витрачені кидки }
      rollBonus: {},      // profileId -> { 'YYYY-MM-DD': докуплені/подаровані кидки }
      pending: {},        // profileId -> виданий, але ще не намальований кидок
      stage2: null,       // друга фігура, доки її не відкрито
      placements: 0,
      startedAt: Date.now(),
      completedAt: null,
      bestCorrect: 0,
    };
    event.boards[clanId] = board;
    if (clan) {
      clan.eventsPlayed = (clan.eventsPlayed || 0) + 1;
    }
    store.save();
  }
  return board ? normalizeBoard(event, board) : null;
}

/**
 * Ліниве приведення дошки до поточної схеми.
 *
 * Дошки, збережені до появи розміру, лімітів і другої фігури, не мають
 * ані падати, ані втрачати намальоване. Полотно тут — ДЖЕРЕЛО ПРАВДИ:
 * розмір відновлюється з нього, а не навпаки. Обрізати полотно не можна
 * ніколи — це стерло б роботу клану.
 */
function normalizeBoard(event, board) {
  const period = PERIODS[event?.periodId] || PERIODS.weekly;
  if (!Array.isArray(board.canvas)) board.canvas = [];
  const len = board.canvas.length;

  if (!Number.isFinite(board.size) || board.size <= 0) {
    const side = Math.round(Math.sqrt(len));
    board.size = len && side * side === len ? side : (event?.size || period.size);
  }
  // Клітинок більше, ніж обіцяє board.size — полотно писав сторонній
  // скрипт із іншим кроком рядка (tools/seed.js, імпорт старої бази).
  // Приймаємо ширше полотно, інакше половина малюнка стала б невидимою.
  if (len > board.size * board.size) board.size = Math.ceil(Math.sqrt(len));
  for (let i = board.canvas.length; i < board.size * board.size; i++) board.canvas[i] = EMPTY;

  if (!board.contributors) board.contributors = {};
  if (!Array.isArray(board.log)) board.log = [];
  if (!board.rollUsage) board.rollUsage = {};
  if (!board.rollBonus) board.rollBonus = {};
  absorbBoardRollLedger(event, board);
  if (!board.pending) board.pending = {};
  if (board.stage2 === undefined) board.stage2 = null;
  if (!Number.isFinite(board.rosterAtStart)) board.rosterAtStart = 1;
  if (!Number.isFinite(board.placements)) board.placements = 0;
  if (!Number.isFinite(board.startedAt)) board.startedAt = event?.startsAt || Date.now();

  if (board.stage2) {
    const s2 = board.stage2;
    if (!Array.isArray(s2.log)) s2.log = [];
    if (!s2.contributors) s2.contributors = {};
    // Полотно другої фігури заводимо лише після вибору картинки: право
    // вибору мають багато кланів, дійде до малювання не кожен.
    if (s2.artKey) {
      if (!Array.isArray(s2.canvas)) s2.canvas = new Array(board.size * board.size).fill(EMPTY);
      for (let i = s2.canvas.length; i < board.size * board.size; i++) s2.canvas[i] = EMPTY;
    }
  }
  return board;
}

/**
 * Порівняння полотна з ціллю. Єдине джерело правди для всіх метрик.
 * Приймає і дошку, і голе полотно — другій фігурі потрібне те саме.
 */
function measure(boardOrCanvas, target) {
  const isCanvas = Array.isArray(boardOrCanvas) || ArrayBuffer.isView(boardOrCanvas);
  const canvas = isCanvas ? boardOrCanvas : boardOrCanvas.canvas;
  let correct = 0;
  let painted = 0;
  for (let i = 0; i < target.pixels.length; i++) {
    // Полотно може бути коротшим за ціль (стара дошка, чужий скрипт) —
    // порожня клітинка чесніша за undefined, який рахувався б як мазок.
    const c = canvas[i] === undefined ? EMPTY : canvas[i];
    if (c !== EMPTY) painted++;
    if (target.pixels[i] !== EMPTY && c === target.pixels[i]) correct++;
  }
  const targetCells = target.filledCount;
  return {
    correct,
    painted,
    wrong: painted - correct,
    targetCells,
    accuracy: targetCells ? correct / targetCells : 0,
    purity: painted ? correct / painted : 0,
  };
}

/** Ціль саме цієї дошки: та сама картинка, але в роздільності клану. */
function boardTarget(event, board) {
  return getTarget(event.id, board.size);
}

// ═══════════════════════════════════════════════════════════════
// ХІД ГРАВЦЯ
// ═══════════════════════════════════════════════════════════════

/** Опівніч UTC наступної доби — момент, коли поновлюються кидки. */
function nextUtcMidnight(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 86400000;
}

/** Останній хід гравця на дошці — кулдаун спільний для обох фігур. */
function lastActionAt(board, profileId) {
  const first = board.contributors?.[profileId]?.lastAt || 0;
  const second = board.stage2?.contributors?.[profileId]?.lastAt || 0;
  return Math.max(first, second);
}

/** Скільки кидків гравцеві лишилось сьогодні. */
function rollState(event, board, profileId, dayKey = utcDayKey()) {
  const period = PERIODS[event.periodId] || PERIODS.weekly;
  const limit = Number.isFinite(event.rollLimitPerDay) ? event.rollLimitPerDay : period.rollLimitPerDay;
  // Лічильники беремо з події; board лишається в сигнатурі, бо виклик
  // завжди має дошку під рукою, а старі дошки ще можуть нести залишки.
  const used = (event.rollUsage?.[profileId]?.[dayKey] || 0)
    + (board.rollUsage?.[profileId]?.[dayKey] || 0);
  const bonus = (event.rollBonus?.[profileId]?.[dayKey] || 0)
    + (board.rollBonus?.[profileId]?.[dayKey] || 0);
  return {
    used,
    limit,
    bonus,
    left: Math.max(0, limit + bonus - used),
    resetsAt: nextUtcMidnight(),
  };
}

/** Позавчорашній облік нікому не потрібен — тримаємо базу компактною. */
function pruneRollDays(byDay, dayKey) {
  const cutoff = new Date(Date.parse(`${dayKey}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  for (const key of Object.keys(byDay)) {
    if (key < cutoff) delete byDay[key];
  }
}

/**
 * Кидок кубиків. Прямокутник видається сервером, щоб клієнт не міг
 * замовити собі 6x6 щоразу.
 *
 * ── ЧОМУ КИДОК СПИСУЄТЬСЯ ПРИ ВИДАЧІ, А НЕ ПРИ МАЛЮВАННІ
 * Якби ліміт списувався при малюванні, гравець перекидав би кубики
 * скільки завгодно, доки не випаде 6×6 — і ліміт перестав би обмежувати
 * бодай щось. Тому кидок коштує одразу. Щоб при цьому нічого не згоряло
 * даремно, виданий і ще не намальований кидок ЗБЕРІГАЄТЬСЯ на дошці:
 * повторний виклик roll() повертає ті самі кубики без нового списання,
 * і навіть перезапуск сервера їх не з'їсть. Правило просте: що випало,
 * тим і малюєш.
 */
function roll(eventId, profileId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію завершено' };
  ensureEvent(event);

  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (!profile.clanId) return { error: 'Для участі потрібен клан' };

  const board = getBoard(event, profile.clanId, { create: true });
  const cooldown = (PERIODS[event.periodId] || PERIODS.weekly).cooldownMs;

  const held = board.pending[profileId];
  if (held && Array.isArray(held.dice)) {
    return {
      ok: true,
      dice: held.dice.slice(),
      cooldownMs: cooldown,
      pending: true,
      rolls: rollState(event, board, profileId),
    };
  }

  const waitMs = lastActionAt(board, profileId) + cooldown - Date.now();
  if (waitMs > 0) return { error: 'Перезарядка', waitMs };

  const dayKey = utcDayKey();
  const state = rollState(event, board, profileId, dayKey);
  if (state.left <= 0) {
    return {
      error: 'Кидки на сьогодні вичерпано',
      code: 'roll_limit',
      resetsAt: state.resetsAt,
      rolls: state,
    };
  }

  const dice = [1 + Math.floor(Math.random() * 6), 1 + Math.floor(Math.random() * 6)];
  if (!event.rollUsage[profileId]) event.rollUsage[profileId] = {};
  event.rollUsage[profileId][dayKey] = (event.rollUsage[profileId][dayKey] || 0) + 1;
  pruneRollDays(event.rollUsage[profileId], dayKey);
  if (event.rollBonus[profileId]) pruneRollDays(event.rollBonus[profileId], dayKey);
  board.pending[profileId] = { dice, at: Date.now(), dayKey };
  store.save();

  return {
    ok: true,
    dice,
    cooldownMs: cooldown,
    pending: false,
    rolls: rollState(event, board, profileId, dayKey),
  };
}

/**
 * Малювання прямокутника. Перемальовувати вже зафарбоване можна —
 * інакше одна помилка назавжди псувала б полотно клану.
 *
 * `stage` обирає полотно: 1 — основна картинка події, 2 — друга фігура.
 * Кидки в обох випадках беруться з ОДНІЄЇ денної норми. Це навмисно:
 * друга фігура має бути стратегічним вибором «відкласти основну заради
 * особистого бонусу», а не безкоштовними додатковими очками.
 */
function paint(eventId, profileId, { r, c, rot, color, stage = 1 } = {}) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію завершено' };
  ensureEvent(event);

  const profile = profiles.getById(profileId);
  if (!profile || !profile.clanId) return { error: 'Для участі потрібен клан' };

  const board = getBoard(event, profile.clanId, { create: true });
  const pending = board.pending[profileId];
  if (!pending || !Array.isArray(pending.dice)) return { error: 'Спочатку кинь кубики' };

  const stageNo = Number(stage) === 2 ? 2 : 1;
  const s2 = board.stage2;
  if (stageNo === 2 && !s2?.artKey) {
    return { error: 'Другу фігуру ще не відкрито', code: 'stage2_locked' };
  }

  const target = stageNo === 2 ? getTarget(s2.artKey, board.size) : boardTarget(event, board);
  const canvas = stageNo === 2 ? s2.canvas : board.canvas;
  const log = stageNo === 2 ? s2.log : board.log;
  const contributors = stageNo === 2 ? s2.contributors : board.contributors;
  const originAt = stageNo === 2 ? (s2.startedAt || board.startedAt) : board.startedAt;

  const colorIdx = Number(color);
  if (!Number.isInteger(colorIdx) || colorIdx < 0 || colorIdx >= target.palette.length) {
    return { error: 'Невідомий колір' };
  }

  const [d1, d2] = pending.dice;
  const w = rot ? d1 : d2;
  const h = rot ? d2 : d1;
  const size = board.size;
  const row = Number(r);
  const col = Number(c);
  if (!Number.isInteger(row) || !Number.isInteger(col)) return { error: 'Некоректна позиція' };
  if (row < 0 || col < 0 || row + h > size || col + w > size) return { error: 'Вихід за межі полотна' };

  const before = measure(canvas, target);

  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      canvas[(row + dr) * size + (col + dc)] = colorIdx;
    }
  }

  const after = measure(canvas, target);
  const gain = after.correct - before.correct;
  const now = Date.now();

  // Журнал — основа і для таймлапсу, і для підрахунку внеску.
  // ci = індекс кольору (не плутати з c = колонка).
  if (log.length < MAX_LOG) {
    log.push({ t: now - originAt, p: profileId, r: row, c: col, w, h, ci: colorIdx });
  }

  const stat = contributors[profileId] || { placements: 0, gain: 0, firstAt: now, lastAt: 0 };
  stat.placements += 1;
  stat.gain += gain;
  stat.lastAt = now;
  contributors[profileId] = stat;

  if (stageNo === 2) {
    s2.placements = (s2.placements || 0) + 1;
    if (!s2.completedAt && after.correct === after.targetCells && after.wrong === 0) {
      s2.completedAt = now;
    }
  } else {
    board.placements += 1;
    board.bestCorrect = Math.max(board.bestCorrect || 0, after.correct);
    if (!board.completedAt && after.correct === after.targetCells && after.wrong === 0) {
      board.completedAt = now;
    }
    // Право на другу фігуру фіксуємо в момент перетину порога, щоб
    // клан не втратив його через випадкове зафарбування навпаки.
    if (!board.stage2?.unlockedAt && after.accuracy >= BONUS_UNLOCK_ACCURACY) {
      markBonusUnlocked(board, now);
    }
  }

  profile.battlePixels = (profile.battlePixels || 0) + Math.max(0, gain);

  delete board.pending[profileId];
  store.save();

  return {
    ok: true,
    stage: stageNo,
    gain,
    stats: after,
    completed: stageNo === 2 ? !!s2.completedAt : !!board.completedAt,
    cell: { r: row, c: col, w, h, color: colorIdx },
    cooldownMs: (PERIODS[event.periodId] || PERIODS.weekly).cooldownMs,
    rolls: rollState(event, board, profileId),
  };
}

// ═══════════════════════════════════════════════════════════════
// ГАМАНЕЦЬ І ЕКОНОМІКА КИДКІВ
//
// Каркас на майбутнє: кидки планують продавати за внутрішню валюту.
// Серверна частина вже працює (гаманець, журнал операцій, видача
// бонусних кидків адміністратором чи подією), але вітрина вимкнена —
// publicEvent віддає лише прапорець, без цін і балансів.
// ═══════════════════════════════════════════════════════════════

/**
 * Гаманець гравця. Створюється ліниво, бо ключа `wallets` немає в
 * базовій схемі store — а дописувати схему заради вимкненої вітрини рано.
 */
function getWallet(profileId, { create = true } = {}) {
  const db = store.get();
  if (!db.wallets) db.wallets = {};
  let wallet = db.wallets[profileId];
  if (!wallet && create) {
    wallet = { profileId, balance: 0, currency: 'coins', ledger: [], createdAt: Date.now() };
    db.wallets[profileId] = wallet;
    store.save();
  }
  return wallet || null;
}

/** Запис у журнал операцій. Журнал обрізаний — це історія, а не бухгалтерія. */
function ledgerAppend(profileId, entry) {
  const wallet = getWallet(profileId);
  wallet.ledger.unshift({ id: randomUUID(), at: Date.now(), ...entry });
  wallet.ledger = wallet.ledger.slice(0, 100);
  store.save();
  return wallet;
}

/**
 * Додає гравцеві кидків понад денну норму — на поточну добу UTC.
 * Серверна функція: викликається адмінкою, нагородою або (згодом) покупкою.
 *
 * @returns {{ok:true, rolls:object}|{error:string}}
 */
function grantBonusRolls(profileId, eventId, count, reason = 'grant') {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  ensureEvent(event);

  const n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n <= 0) return { error: 'Кількість кидків має бути додатною' };

  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (!profile.clanId) return { error: 'Для участі потрібен клан' };

  const board = getBoard(event, profile.clanId, { create: true });
  const dayKey = utcDayKey();
  if (!event.rollBonus[profileId]) event.rollBonus[profileId] = {};
  event.rollBonus[profileId][dayKey] = (event.rollBonus[profileId][dayKey] || 0) + n;
  pruneRollDays(event.rollBonus[profileId], dayKey);

  ledgerAppend(profileId, {
    type: 'grant',
    currency: 'rolls',
    amount: n,
    reason: String(reason || 'grant').slice(0, 80),
    eventId,
    dayKey,
  });
  store.save();

  return { ok: true, rolls: rollState(event, board, profileId, dayKey) };
}

/**
 * Покупка кидків за валюту. Шлях коду існує й покритий тестом, але
 * поки ECONOMY.enabled = false, він нічого не змінює — і саме це
 * перевіряється: вимкнена вітрина не має списувати ані монет, ані нічого.
 */
function purchaseRolls(profileId, eventId, packId) {
  if (!ECONOMY.enabled) {
    return {
      error: 'Купівля кидків у розробці',
      code: 'in_development',
      status: ECONOMY.status,
    };
  }

  const pack = ROLL_PACKS.find((p) => p.id === packId);
  if (!pack) return { error: 'Невідомий набір', code: 'unknown_pack' };
  const wallet = getWallet(profileId);
  if (wallet.balance < pack.price) {
    return { error: 'Недостатньо валюти', code: 'insufficient_funds' };
  }

  wallet.balance -= pack.price;
  ledgerAppend(profileId, {
    type: 'purchase',
    currency: pack.currency,
    amount: -pack.price,
    reason: pack.id,
    eventId,
  });
  return grantBonusRolls(profileId, eventId, pack.rolls, `purchase:${pack.id}`);
}

// ═══════════════════════════════════════════════════════════════
// ДРУГА ФІГУРА
// ═══════════════════════════════════════════════════════════════

/** Заводить запис про право на другу фігуру. Картинка обирається окремо. */
function markBonusUnlocked(board, at = Date.now()) {
  if (!board.stage2) {
    board.stage2 = {
      artKey: null,
      canvas: null,
      log: [],
      contributors: {},
      placements: 0,
      unlockedAt: at,
      startedAt: null,
      completedAt: null,
    };
  } else if (!board.stage2.unlockedAt) {
    board.stage2.unlockedAt = at;
  }
  return board.stage2;
}

/** Роль гравця у клані. У clans.js готового хелпера немає — читаємо склад. */
function roleOf(clan, profileId) {
  if (!clan) return null;
  if (clan.leaderId === profileId) return clans.ROLE_LEADER;
  return clan.members.find((m) => m.id === profileId)?.role || null;
}

function canChooseBonus(clan, profileId) {
  const role = roleOf(clan, profileId);
  return role === clans.ROLE_LEADER || role === clans.ROLE_OFFICER;
}

/**
 * Кандидати на другу фігуру для конкретного клану.
 *
 * @returns {{eventId,clanId,threshold,accuracy,unlocked,unlockedAt,chosen,size,options:Array,stage2:object|null}|null}
 */
function getBonusOptions(eventId, clanId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return null;
  ensureEvent(event);
  const board = getBoard(event, clanId);
  if (!board) return null;

  const stats = measure(board, boardTarget(event, board));
  if (stats.accuracy >= BONUS_UNLOCK_ACCURACY && !board.stage2?.unlockedAt) {
    // Дошку могли домалювати сторонніми шляхами (адмінка, імпорт) —
    // право фіксуємо й тут, а не лише в paint().
    markBonusUnlocked(board);
    store.save();
  }

  const unlocked = !!board.stage2?.unlockedAt;
  return {
    eventId,
    clanId,
    threshold: BONUS_UNLOCK_ACCURACY,
    accuracy: Math.round(stats.accuracy * 1000) / 1000,
    unlocked,
    unlockedAt: board.stage2?.unlockedAt || null,
    chosen: board.stage2?.artKey || null,
    size: board.size,
    options: event.bonusOptions.map((opt) => {
      const art = getTarget(opt.artKey, board.size);
      return {
        artKey: opt.artKey,
        name: art.name,
        palette: art.palette,
        filledCount: art.filledCount,
        pixels: Array.from(art.pixels),
      };
    }),
    stage2: publicStage2(event, board),
  };
}

/**
 * Вибір другої фігури. Вибирає лідер або офіцер — рішення спільне для
 * всього клану, і зробити його має той, хто відповідає за клан.
 *
 * @returns {{ok:true, stage2:object}|{error:string, code?:string}}
 */
function chooseBonus(eventId, clanId, artKey, profileId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію завершено' };
  ensureEvent(event);

  const board = getBoard(event, clanId);
  if (!board) return { error: 'Клан ще не почав малювати' };

  const clan = clans.getById(clanId);
  if (!clan) return { error: 'Клан не знайдено' };
  if (profiles.getById(profileId)?.clanId !== clanId) {
    return { error: 'Ти не в цьому клані', code: 'forbidden' };
  }
  if (!canChooseBonus(clan, profileId)) {
    return { error: 'Обирати другу фігуру може лідер або офіцер', code: 'forbidden' };
  }

  const stats = measure(board, boardTarget(event, board));
  if (stats.accuracy < BONUS_UNLOCK_ACCURACY && !board.stage2?.unlockedAt) {
    return {
      error: `Друга фігура відкривається з ${Math.round(BONUS_UNLOCK_ACCURACY * 100)}% точності`,
      code: 'locked',
      accuracy: Math.round(stats.accuracy * 1000) / 1000,
      threshold: BONUS_UNLOCK_ACCURACY,
    };
  }
  if (board.stage2?.artKey) {
    return { error: 'Другу фігуру вже обрано', code: 'already_chosen', artKey: board.stage2.artKey };
  }
  if (!event.bonusOptions.some((o) => o.artKey === artKey)) {
    return { error: 'Такої фігури немає серед варіантів', code: 'unknown_art' };
  }

  const now = Date.now();
  const s2 = markBonusUnlocked(board, now);
  s2.artKey = artKey;
  s2.canvas = new Array(board.size * board.size).fill(EMPTY);
  s2.startedAt = now;
  store.save();

  return { ok: true, stage2: publicStage2(event, board) };
}

/** Подання другої фігури для клієнта. null, доки право не відкрите. */
function publicStage2(event, board) {
  const s2 = board.stage2;
  if (!s2?.unlockedAt) return null;
  const base = {
    unlockedAt: s2.unlockedAt,
    artKey: s2.artKey || null,
    startedAt: s2.startedAt || null,
    completedAt: s2.completedAt || null,
    placements: s2.placements || 0,
  };
  if (!s2.artKey) return base;

  const art = getTarget(s2.artKey, board.size);
  return {
    ...base,
    size: board.size,
    name: art.name,
    palette: art.palette,
    target: Array.from(art.pixels),
    filledCount: art.filledCount,
    canvas: s2.canvas,
    stats: measure(s2.canvas, art),
    contributors: Object.entries(s2.contributors)
      .map(([id, s]) => ({
        id,
        name: profiles.getById(id)?.name || '—',
        placements: s.placements,
        gain: s.gain,
      }))
      .sort((a, b) => b.gain - a.gain)
      .slice(0, 50),
  };
}

// ═══════════════════════════════════════════════════════════════
// ПІДРАХУНОК БАЛУ КЛАНУ
// ═══════════════════════════════════════════════════════════════

/**
 * ВІДДАЧА рахується у ЧАСТКАХ ВЛАСНОЇ КАРТИНКИ на одного учасника, а не
 * в пікселях. Відколи полотно росте зі складом, сира кількість пікселів
 * зіграла б на боці великих: їхнє полотно більше, тому й «пікселів на
 * людину» назбирується більше за тієї самої якості гри. Частка картинки
 * від розміру полотна не залежить — і метрика знову міряє те, заради
 * чого її вводили: скільки роботи припало на одну людину.
 *
 * @param {object} board
 * @param {object} target ціль У РОЗДІЛЬНОСТІ ЦІЄЇ дошки
 * @param {object} event
 * @param {number} fieldMaxPerCapita нормувальник ВІДДАЧІ по всьому полю кланів
 */
function scoreBoard(board, target, event, fieldMaxPerCapita) {
  const m = measure(board, target);
  const contributors = Object.keys(board.contributors).length;
  const roster = Math.max(1, board.rosterAtStart);

  const activity = Math.min(1, contributors / roster);
  const perCapita = contributors ? m.correct / contributors : 0;
  const perCapitaShare = contributors ? m.accuracy / contributors : 0;
  const efficiency = fieldMaxPerCapita > 0 ? Math.min(1, perCapitaShare / fieldMaxPerCapita) : 0;

  let speed = 0;
  if (board.completedAt) {
    const span = Math.max(1, event.endsAt - event.startsAt);
    const elapsed = Math.max(0, board.completedAt - event.startsAt);
    speed = Math.max(0, 1 - elapsed / span);
  }

  const parts = {
    accuracy: WEIGHTS.accuracy * Math.pow(m.accuracy, 1.2),
    purity: WEIGHTS.purity * m.purity,
    activity: WEIGHTS.activity * activity,
    efficiency: WEIGHTS.efficiency * efficiency,
    speed: WEIGHTS.speed * speed,
  };
  const total = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));

  return {
    clanId: board.clanId,
    total,
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])),
    metrics: {
      ...m,
      accuracy: Math.round(m.accuracy * 1000) / 1000,
      purity: Math.round(m.purity * 1000) / 1000,
      activity: Math.round(activity * 1000) / 1000,
      efficiency: Math.round(efficiency * 1000) / 1000,
      speed: Math.round(speed * 1000) / 1000,
      contributors,
      roster,
      size: board.size,
      perCapita: Math.round(perCapita * 10) / 10,
      perCapitaShare: Math.round(perCapitaShare * 10000) / 10000,
      placements: board.placements,
      completedAt: board.completedAt,
    },
  };
}

/** Таблиця події. Використовується і наживо, і при закритті. */
function standings(eventId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return [];
  ensureEvent(event);

  // Кожна дошка міряється ціллю СВОЄЇ роздільності — картинка та сама,
  // полотно різне.
  const boards = Object.values(event.boards).map((b) => normalizeBoard(event, b));
  // ВІДДАЧА нормується на найкращий показник поля — метрика
  // самокалібрується під фактичну явку, без магічних констант.
  let fieldMaxPerCapita = 0;
  for (const b of boards) {
    const contributors = Object.keys(b.contributors).length;
    if (!contributors) continue;
    const m = measure(b, boardTarget(event, b));
    fieldMaxPerCapita = Math.max(fieldMaxPerCapita, m.accuracy / contributors);
  }

  return boards
    .map((b) => {
      const scored = scoreBoard(b, boardTarget(event, b), event, fieldMaxPerCapita);
      const clan = clans.getById(b.clanId);
      return {
        ...scored,
        // Обличчя клану — аватарка. Емодзі лишається в подачі, але вже
        // як заготовка під майбутні реакції, а не як ідентичність.
        clan: clan
          ? {
              id: clan.id, tag: clan.tag, name: clan.name,
              avatar: clans.avatarFor(clan), emoji: clan.emoji, color: clan.color,
            }
          : { id: b.clanId, tag: '???', name: 'Розформований клан', emoji: '❔', color: '#666' },
      };
    })
    .sort((a, b) => b.total - a.total || (a.metrics.completedAt || Infinity) - (b.metrics.completedAt || Infinity))
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

// ═══════════════════════════════════════════════════════════════
// ЗАКРИТТЯ ТА НАГОРОДИ
// ═══════════════════════════════════════════════════════════════
function finalize(eventId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event || event.status === 'finished') return db.eventResults[eventId] || null;

  const table = standings(eventId);
  const awards = [];

  // Довша подія коштує більше очок: тижнева важить як два з половиною дні
  // щоденного виклику, місячна — як п'ять.
  const PERIOD_WEIGHT = { daily: 1, weekly: 2.5, monthly: 5 };
  const weight = PERIOD_WEIGHT[event.periodId] || 1;
  const board = event.boards;

  table.forEach((row) => {
    const clan = clans.getById(row.clanId);
    if (!clan) return;
    const members = clans.memberIds(row.clanId);
    const granted = [];

    // Нагорода клану в його власному рейтингу — стара шкала престижу.
    let clanPrestige = 0;
    if (row.metrics.accuracy >= 1) {
      clanPrestige += REWARDS.completion.rating;
      granted.push(REWARDS.completion.label);
    }
    if (row.metrics.activity >= REWARDS.participation.threshold) {
      clanPrestige += REWARDS.participation.rating;
      granted.push(REWARDS.participation.label);
    }
    if (row.rank <= 10 && row.rank > 3) {
      clanPrestige += REWARDS.top10.rating;
      granted.push(REWARDS.top10.label);
    }
    if (row.rank <= 3) {
      const podium = REWARDS.podium[row.rank - 1];
      clanPrestige += podium.rating;
      granted.push(podium.label);
      clans.grantCosmetic(row.clanId, podium.cosmetic);
      members.forEach((id) => profiles.grantCosmetic(id, podium.cosmetic));
      if (row.rank === 1) clan.eventsWon = (clan.eventsWon || 0) + 1;
    }
    if (clanPrestige > 0) clans.addRating(row.clanId, clanPrestige);

    // ── Особисті рейтингові очки: за МІСЦЕМ клану, але з коефіцієнтом
    //    власного внеску. Інакше пасивний учасник великого клану
    //    отримував би стільки ж, скільки той, хто малював усю подію.
    const contributions = board[row.clanId]?.contributors || {};
    const totalGain = Object.values(contributions).reduce((s, c) => s + Math.max(0, c.gain || 0), 0);
    const bonusRp = Math.round(
      ((row.metrics.accuracy >= 1 ? 25 : 0) +
        (row.metrics.activity >= REWARDS.participation.threshold ? 10 : 0)) * weight
    );

    const perMemberRp = {};
    members.forEach((id) => {
      const mine = Math.max(0, contributions[id]?.gain || 0);
      // Частка внеску відносно найактивнішого — так метрика не залежить
      // від розміру полотна й кількості людей.
      const share = totalGain > 0 ? mine / (totalGain / Math.max(1, Object.keys(contributions).length)) : 0;
      const placementRp = Math.round(
        rating.rpForBattlePlacement(row.rank, table.length, Math.min(1, share)) * weight
      );
      const total = placementRp + (mine > 0 ? bonusRp : Math.round(bonusRp * 0.25));
      if (total > 0) {
        rankings.awardRp(id, total, 'battle', { eventId, rank: row.rank, contributed: mine });
        perMemberRp[id] = total;
      }
    });

    // ── Друга фігура платить ОСОБИСТО і лише тим, хто над нею працював.
    //    У таблицю вона не входить свідомо: інакше великий клан, який
    //    закриває дві картинки, знову обходив би малий за самим розміром.
    const stage2 = board[row.clanId]?.stage2;
    const stage2Rp = {};
    if (stage2?.completedAt) {
      const s2contrib = stage2.contributors || {};
      const s2total = Object.values(s2contrib).reduce((s, c) => s + Math.max(0, c.gain || 0), 0);
      const s2count = Math.max(1, Object.keys(s2contrib).length);
      members.forEach((id) => {
        const mine = Math.max(0, s2contrib[id]?.gain || 0);
        if (mine <= 0) return;
        const share = s2total > 0 ? Math.min(1, mine / (s2total / s2count)) : 0;
        const rp = Math.round(STAGE2_BONUS_RP * share * weight);
        if (rp > 0) {
          rankings.awardRp(id, rp, 'battle-bonus', { eventId, artKey: stage2.artKey });
          stage2Rp[id] = rp;
          perMemberRp[id] = (perMemberRp[id] || 0) + rp;
        }
      });
    }

    const values = Object.values(perMemberRp);
    awards.push({
      clanId: row.clanId,
      rank: row.rank,
      clanPrestige,
      rpMin: values.length ? Math.min(...values) : 0,
      rpMax: values.length ? Math.max(...values) : 0,
      granted,
      memberCount: members.length,
      stage2: stage2?.artKey
        ? {
            artKey: stage2.artKey,
            completedAt: stage2.completedAt || null,
            rewarded: Object.keys(stage2Rp).length,
            rpTotal: Object.values(stage2Rp).reduce((a, b) => a + b, 0),
          }
        : null,
    });
  });

  event.status = 'finished';
  event.finishedAt = Date.now();
  db.eventResults[eventId] = {
    eventId,
    finishedAt: event.finishedAt,
    table: table.map((r) => ({ ...r, clanId: r.clanId })),
    awards,
  };
  store.save();
  return db.eventResults[eventId];
}

// ═══════════════════════════════════════════════════════════════
// ПОДАННЯ ДЛЯ КЛІЄНТА
// ═══════════════════════════════════════════════════════════════
function publicEvent(eventId, profileId = null) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return null;
  ensureEvent(event);
  const profile = profileId ? profiles.getById(profileId) : null;
  const clanId = profile?.clanId || null;
  const board = clanId && event.boards[clanId] ? normalizeBoard(event, event.boards[clanId]) : null;

  // `size` — це роздільність, у якій грає САМЕ ЦЕЙ гравець: полотно клану
  // і ціль мають збігатися, інакше клієнт малює одне поверх іншого.
  // Довідковий розмір періоду віддається окремо як eventSize.
  const size = board ? board.size : event.size;
  const target = getTarget(event.id, size);
  const stats = board ? measure(board, target) : null;

  return {
    id: event.id,
    periodId: event.periodId,
    periodLabel: PERIODS[event.periodId].label,
    periodKey: event.periodKey,
    size,
    eventSize: event.size,
    status: event.status,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    cooldownMs: PERIODS[event.periodId].cooldownMs,
    rollLimitPerDay: event.rollLimitPerDay,
    // Вітрина економіки вимкнена: ні цін, ні балансів, ні точок входу.
    economy: { enabled: ECONOMY.enabled, status: ECONOMY.status },
    target: {
      name: target.name,
      palette: target.palette,
      pixels: Array.from(target.pixels),
      filledCount: target.filledCount,
      isCustom: !!target.isCustom,
    },
    myBoard: board
      ? {
          clanId,
          size: board.size,
          canvas: board.canvas,
          stats,
          contributors: Object.keys(board.contributors).length,
          rosterAtStart: board.rosterAtStart,
          placements: board.placements,
          completedAt: board.completedAt,
          myStats: board.contributors[profileId] || null,
          rolls: profileId ? rollState(event, board, profileId) : null,
          // Виданий і ще не намальований кидок: після перезавантаження
          // сторінки гравець має побачити ті самі кубики, а не втратити їх.
          pendingDice: profileId ? board.pending[profileId]?.dice || null : null,
          bonus: {
            threshold: BONUS_UNLOCK_ACCURACY,
            unlocked: !!board.stage2?.unlockedAt || (stats?.accuracy || 0) >= BONUS_UNLOCK_ACCURACY,
            chosen: board.stage2?.artKey || null,
          },
          stage2: publicStage2(event, board),
          // Поіменний внесок — панель "хто скільки зробив" має бути видима
          // під час події, а не лише в таймлапсі після неї.
          contributorList: Object.entries(board.contributors)
            .map(([id, s]) => ({
              id,
              name: profiles.getById(id)?.name || '—',
              placements: s.placements,
              gain: s.gain,
              isMe: id === profileId,
            }))
            .sort((a, b) => b.gain - a.gain)
            .slice(0, 50),
        }
      : null,
    standings: standings(eventId).slice(0, 20),
  };
}

/**
 * Дані для таймлапсу: журнал розміщень клану + метадані.
 * @param {number} stage 1 — основна картинка, 2 — друга фігура.
 */
function timelapse(eventId, clanId, stage = 1) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return null;
  ensureEvent(event);
  if (!event.boards[clanId]) return null;
  const board = normalizeBoard(event, event.boards[clanId]);
  const clan = clans.getById(clanId);

  const stageNo = Number(stage) === 2 ? 2 : 1;
  const s2 = board.stage2;
  if (stageNo === 2 && !s2?.artKey) return null;

  const target = stageNo === 2 ? getTarget(s2.artKey, board.size) : boardTarget(event, board);
  const canvas = stageNo === 2 ? s2.canvas : board.canvas;
  const log = stageNo === 2 ? s2.log : board.log;
  const contributors = stageNo === 2 ? s2.contributors : board.contributors;
  const startedAt = stageNo === 2 ? (s2.startedAt || board.startedAt) : board.startedAt;
  const completedAt = stageNo === 2 ? s2.completedAt : board.completedAt;

  return {
    eventId,
    stage: stageNo,
    periodLabel: PERIODS[event.periodId].label,
    periodKey: event.periodKey,
    size: board.size,
    palette: target.palette,
    targetName: target.name,
    // Оригінал потрібен для фінального кадру "оригінал / копія" в
    // експортованому відео, тому таймлапс віддається самодостатнім —
    // його можна показати без завантаження самої події.
    targetPixels: Array.from(target.pixels),
    clan: clan
      ? {
          tag: clan.tag, name: clan.name, color: clan.color,
          // Аватарка потрібна й у відео: титри малює videoExport.
          avatar: clans.avatarFor(clan), emoji: clan.emoji,
        }
      : null,
    durationMs: (completedAt || Date.now()) - startedAt,
    log,
    finalStats: measure(canvas, target),
    contributors: Object.entries(contributors)
      .map(([id, s]) => ({
        id,
        name: profiles.getById(id)?.name || '—',
        placements: s.placements,
        gain: s.gain,
      }))
      .sort((a, b) => b.gain - a.gain),
    // Клієнт має знати, чи є що показувати другим кадром.
    hasStage2: !!s2?.artKey,
  };
}

function listEvents() {
  const db = store.get();
  return Object.values(db.events)
    .sort((a, b) => b.startsAt - a.startsAt)
    .slice(0, 20)
    .map((e) => ({
      id: e.id,
      periodId: e.periodId,
      periodLabel: PERIODS[e.periodId].label,
      periodKey: e.periodKey,
      status: e.status,
      startsAt: e.startsAt,
      endsAt: e.endsAt,
      clanCount: Object.keys(e.boards).length,
    }));
}

module.exports = {
  PERIODS,
  WEIGHTS,
  REWARDS,
  COSMETICS,
  ECONOMY,
  EMPTY,
  BONUS_UNLOCK_ACCURACY,
  STAGE2_BONUS_RP,
  getCurrentEvent,
  getBoard,
  getTarget,
  invalidateTarget,
  computeBoardSize,
  measure,
  roll,
  paint,
  rollState,
  grantBonusRolls,
  purchaseRolls,
  getWallet,
  getBonusOptions,
  chooseBonus,
  standings,
  finalize,
  finalizeExpired,
  publicEvent,
  timelapse,
  listEvents,
  eventIdFor,
};
