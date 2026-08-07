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
 * бал складається з чотирьох незалежних складових, і дві з них
 * навмисно нормалізовані на розмір складу:
 *
 *   ТОЧНІСТЬ    — скільки пікселів збіглося з оригіналом
 *   ЧИСТОТА     — частка корисних пікселів серед намальованих
 *                 (великий неорганізований клан мажe одне поверх одного)
 *   АКТИВНІСТЬ  — частка складу, що реально взяла участь
 *                 (мобілізувати 20 з 20 легше, ніж 200 з 200)
 *   ВІДДАЧА     — корисних пікселів на одного учасника
 *                 (метрика, у якій розмір не дає жодної переваги)
 *   ШВИДКІСТЬ   — лише для тих, хто завершив на 100%
 *
 * Малий, але злагоджений клан виграє за АКТИВНІСТЮ, ЧИСТОТОЮ та ВІДДАЧЕЮ,
 * навіть якщо велетень завершив раніше.
 */

const { randomUUID } = require('crypto');
const store = require('./store');
const profiles = require('./profiles');
const clans = require('./clans');
const rating = require('./rating');
const rankings = require('./rankings');
const { generatePixelArt } = require('./pixelArt');
const { utcDayKey, utcWeekKey, utcMonthKey } = require('./rng');

const EMPTY = -1;

// ── Періоди подій. Розмір полотна росте з тривалістю: денний спринт
//    має бути реально завершуваним, місячний — епічним.
const PERIODS = {
  daily: { id: 'daily', label: 'Денна', size: 24, durationMs: 86400000, cooldownMs: 3000 },
  weekly: { id: 'weekly', label: 'Тижнева', size: 32, durationMs: 7 * 86400000, cooldownMs: 4000 },
  monthly: { id: 'monthly', label: 'Місячна', size: 48, durationMs: 30 * 86400000, cooldownMs: 5000 },
};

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

function getTarget(eventId, size) {
  if (targetCache.has(eventId)) return targetCache.get(eventId);

  // Адміністратор міг завантажити власну картинку замість згенерованої.
  const custom = loadCustomTarget(eventId);
  if (custom && custom.size === size) {
    const art = {
      key: eventId,
      name: custom.name,
      width: size,
      height: size,
      palette: custom.palette,
      pixels: Int16Array.from(custom.pixels),
      filledCount: custom.filledCount,
      isCustom: true,
    };
    targetCache.set(eventId, art);
    return art;
  }

  const art = generatePixelArt(eventId, { size });
  targetCache.set(eventId, art);
  return art;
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
  if (eventId) targetCache.delete(eventId);
  else targetCache.clear();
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
      startsAt,
      endsAt,
      status: 'active',
      boards: {},      // clanId -> дошка клану
      finishedAt: null,
    };
    db.events[id] = event;
    store.save();
  }

  // Побічний ефект, але дешевий і надійний: закриваємо все прострочене.
  finalizeExpired();
  return event;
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
  let board = event.boards[clanId];
  if (!board && create) {
    const clan = clans.getById(clanId);
    board = {
      clanId,
      // Склад фіксується НА СТАРТІ участі — інакше клан міг би
      // накрутити активність, викинувши пасивних перед фінішем.
      rosterAtStart: clan ? clan.members.length : 1,
      canvas: new Array(event.size * event.size).fill(EMPTY),
      log: [],
      contributors: {},   // profileId -> { placements, correctDelta, firstAt, lastAt }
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
  return board || null;
}

/** Порівняння полотна з ціллю. Єдине джерело правди для всіх метрик. */
function measure(board, target) {
  let correct = 0;
  let painted = 0;
  for (let i = 0; i < target.pixels.length; i++) {
    const c = board.canvas[i];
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

// ═══════════════════════════════════════════════════════════════
// ХІД ГРАВЦЯ
// ═══════════════════════════════════════════════════════════════

const pendingRolls = new Map(); // `${eventId}:${profileId}` -> { dice, at }

/**
 * Кидок кубиків. Прямокутник видається сервером, щоб клієнт не міг
 * замовити собі 6x6 щоразу.
 */
function roll(eventId, profileId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію завершено' };

  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (!profile.clanId) return { error: 'Для участі потрібен клан' };

  const key = `${eventId}:${profileId}`;
  const board = getBoard(event, profile.clanId, { create: true });
  const cooldown = PERIODS[event.periodId].cooldownMs;
  const last = board.contributors[profileId]?.lastAt || 0;
  const waitMs = last + cooldown - Date.now();
  if (waitMs > 0) return { error: 'Перезарядка', waitMs };

  const dice = [1 + Math.floor(Math.random() * 6), 1 + Math.floor(Math.random() * 6)];
  pendingRolls.set(key, { dice, at: Date.now() });
  return { ok: true, dice, cooldownMs: cooldown };
}

/**
 * Малювання прямокутника. Перемальовувати вже зафарбоване можна —
 * інакше одна помилка назавжди псувала б полотно клану.
 */
function paint(eventId, profileId, { r, c, rot, color }) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію завершено' };

  const profile = profiles.getById(profileId);
  if (!profile || !profile.clanId) return { error: 'Для участі потрібен клан' };

  const key = `${eventId}:${profileId}`;
  const pending = pendingRolls.get(key);
  if (!pending) return { error: 'Спочатку кинь кубики' };

  const target = getTarget(event.id, event.size);
  const colorIdx = Number(color);
  if (!Number.isInteger(colorIdx) || colorIdx < 0 || colorIdx >= target.palette.length) {
    return { error: 'Невідомий колір' };
  }

  const [d1, d2] = pending.dice;
  const w = rot ? d1 : d2;
  const h = rot ? d2 : d1;
  const size = event.size;
  const row = Number(r);
  const col = Number(c);
  if (!Number.isInteger(row) || !Number.isInteger(col)) return { error: 'Некоректна позиція' };
  if (row < 0 || col < 0 || row + h > size || col + w > size) return { error: 'Вихід за межі полотна' };

  const board = getBoard(event, profile.clanId, { create: true });
  const before = measure(board, target);

  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      board.canvas[(row + dr) * size + (col + dc)] = colorIdx;
    }
  }

  const after = measure(board, target);
  const gain = after.correct - before.correct;
  const now = Date.now();

  // Журнал — основа і для таймлапсу, і для підрахунку внеску.
  // ci = індекс кольору (не плутати з c = колонка).
  if (board.log.length < MAX_LOG) {
    board.log.push({ t: now - board.startedAt, p: profileId, r: row, c: col, w, h, ci: colorIdx });
  }

  const stat = board.contributors[profileId] || { placements: 0, gain: 0, firstAt: now, lastAt: 0 };
  stat.placements += 1;
  stat.gain += gain;
  stat.lastAt = now;
  board.contributors[profileId] = stat;
  board.placements += 1;
  board.bestCorrect = Math.max(board.bestCorrect, after.correct);

  profile.battlePixels = (profile.battlePixels || 0) + Math.max(0, gain);

  if (!board.completedAt && after.correct === after.targetCells && after.wrong === 0) {
    board.completedAt = now;
  }

  pendingRolls.delete(key);
  store.save();

  return {
    ok: true,
    gain,
    stats: after,
    completed: !!board.completedAt,
    cell: { r: row, c: col, w, h, color: colorIdx },
    cooldownMs: PERIODS[event.periodId].cooldownMs,
  };
}

// ═══════════════════════════════════════════════════════════════
// ПІДРАХУНОК БАЛУ КЛАНУ
// ═══════════════════════════════════════════════════════════════

/**
 * @param {object} board
 * @param {object} target
 * @param {object} event
 * @param {number} fieldMaxPerCapita нормувальник ВІДДАЧІ по всьому полю кланів
 */
function scoreBoard(board, target, event, fieldMaxPerCapita) {
  const m = measure(board, target);
  const contributors = Object.keys(board.contributors).length;
  const roster = Math.max(1, board.rosterAtStart);

  const activity = Math.min(1, contributors / roster);
  const perCapita = contributors ? m.correct / contributors : 0;
  const efficiency = fieldMaxPerCapita > 0 ? Math.min(1, perCapita / fieldMaxPerCapita) : 0;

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
      perCapita: Math.round(perCapita * 10) / 10,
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
  const target = getTarget(event.id, event.size);

  const boards = Object.values(event.boards);
  // ВІДДАЧА нормується на найкращий показник поля — метрика
  // самокалібрується під фактичну явку, без магічних констант.
  let fieldMaxPerCapita = 0;
  for (const b of boards) {
    const contributors = Object.keys(b.contributors).length;
    if (!contributors) continue;
    const m = measure(b, target);
    fieldMaxPerCapita = Math.max(fieldMaxPerCapita, m.correct / contributors);
  }

  return boards
    .map((b) => {
      const scored = scoreBoard(b, target, event, fieldMaxPerCapita);
      const clan = clans.getById(b.clanId);
      return {
        ...scored,
        clan: clan
          ? { id: clan.id, tag: clan.tag, name: clan.name, emoji: clan.emoji, color: clan.color }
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

    const values = Object.values(perMemberRp);
    awards.push({
      clanId: row.clanId,
      rank: row.rank,
      clanPrestige,
      rpMin: values.length ? Math.min(...values) : 0,
      rpMax: values.length ? Math.max(...values) : 0,
      granted,
      memberCount: members.length,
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
  const target = getTarget(event.id, event.size);
  const profile = profileId ? profiles.getById(profileId) : null;
  const clanId = profile?.clanId || null;
  const board = clanId ? event.boards[clanId] : null;

  return {
    id: event.id,
    periodId: event.periodId,
    periodLabel: PERIODS[event.periodId].label,
    periodKey: event.periodKey,
    size: event.size,
    status: event.status,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    cooldownMs: PERIODS[event.periodId].cooldownMs,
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
          canvas: board.canvas,
          stats: measure(board, target),
          contributors: Object.keys(board.contributors).length,
          rosterAtStart: board.rosterAtStart,
          placements: board.placements,
          completedAt: board.completedAt,
          myStats: board.contributors[profileId] || null,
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

/** Дані для таймлапсу: журнал розміщень клану + метадані. */
function timelapse(eventId, clanId) {
  const db = store.get();
  const event = db.events[eventId];
  if (!event) return null;
  const board = event.boards[clanId];
  if (!board) return null;
  const target = getTarget(event.id, event.size);
  const clan = clans.getById(clanId);

  return {
    eventId,
    periodLabel: PERIODS[event.periodId].label,
    periodKey: event.periodKey,
    size: event.size,
    palette: target.palette,
    targetName: target.name,
    // Оригінал потрібен для фінального кадру "оригінал / копія" в
    // експортованому відео, тому таймлапс віддається самодостатнім —
    // його можна показати без завантаження самої події.
    targetPixels: Array.from(target.pixels),
    clan: clan ? { tag: clan.tag, name: clan.name, emoji: clan.emoji, color: clan.color } : null,
    durationMs: (board.completedAt || Date.now()) - board.startedAt,
    log: board.log,
    finalStats: measure(board, target),
    contributors: Object.entries(board.contributors)
      .map(([id, s]) => ({
        id,
        name: profiles.getById(id)?.name || '—',
        placements: s.placements,
        gain: s.gain,
      }))
      .sort((a, b) => b.gain - a.gain),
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
  EMPTY,
  getCurrentEvent,
  getBoard,
  getTarget,
  invalidateTarget,
  measure,
  roll,
  paint,
  standings,
  finalize,
  finalizeExpired,
  publicEvent,
  timelapse,
  listEvents,
  eventIdFor,
};
