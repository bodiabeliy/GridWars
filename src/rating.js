'use strict';
/**
 * РЕЙТИНГОВІ ОЧКИ ТА ЛІГИ.
 *
 * Ключове рішення: результат гри НЕ визначає рейтинг напряму. Замість
 * «набрав 8571 бал → отримав 8571 рейтингу» гравець отримує рейтингові
 * очки (RP) за МІСЦЕ серед усіх, хто грав того дня.
 *
 * Чому так краще:
 *  - бали різних режимів непорівнянні між собою, а місця — порівнянні;
 *  - інфляція балів (легша головоломка = всім більше) не роздуває рейтинг;
 *  - навіть слабкий результат дає +5, тож прогрес є завжди.
 *
 * Модуль чистий: жодного стану, лише математика. Стан і нарахування —
 * у rankings.js.
 */

// ═══════════════════════════════════════════════════════════════
// ЛІГИ
// ═══════════════════════════════════════════════════════════════

/**
 * Пороги підібрані під темп ~1000 RP на тиждень в активного гравця:
 * Срібло за тиждень, Золото за два, Легенда — приблизно за рік.
 * Ліги лише зростають: RP не згорають, тож демоції немає — це відповідає
 * задумові «навіть поза ТОПом гравець поступово просувається вперед».
 */
const LEAGUES = [
  { id: 'bronze', icon: '🟫', name: 'Bronze', min: 0 },
  { id: 'silver', icon: '⬜', name: 'Silver', min: 750 },
  { id: 'gold', icon: '🟨', name: 'Gold', min: 2000 },
  { id: 'platinum', icon: '🟦', name: 'Platinum', min: 4500 },
  { id: 'diamond', icon: '🟪', name: 'Diamond', min: 9000 },
  { id: 'master', icon: '🟥', name: 'Master', min: 16000 },
  { id: 'grandmaster', icon: '⚫', name: 'Grandmaster', min: 27000 },
  { id: 'legend', icon: '👑', name: 'Legend', min: 45000 },
];

const LEAGUE_BY_ID = new Map(LEAGUES.map((l) => [l.id, l]));

/** Ліга, яка відповідає накопиченим за сезон очкам. */
function leagueFor(seasonRp) {
  const rp = Math.max(0, seasonRp || 0);
  let found = LEAGUES[0];
  for (const l of LEAGUES) {
    if (rp >= l.min) found = l;
    else break;
  }
  return found;
}

function leagueIndex(leagueId) {
  return LEAGUES.findIndex((l) => l.id === leagueId);
}

/** Прогрес усередині ліги — для смужки «скільки до наступної». */
function leagueProgress(seasonRp) {
  const rp = Math.max(0, seasonRp || 0);
  const current = leagueFor(rp);
  const idx = leagueIndex(current.id);
  const next = LEAGUES[idx + 1] || null;
  if (!next) {
    return { current, next: null, progress: 1, toNext: 0, inLeague: rp - current.min, span: 0 };
  }
  const span = next.min - current.min;
  const inLeague = rp - current.min;
  return {
    current,
    next,
    progress: span > 0 ? Math.min(1, inLeague / span) : 1,
    toNext: Math.max(0, next.min - rp),
    inLeague,
    span,
  };
}

// ═══════════════════════════════════════════════════════════════
// РЕЙТИНГОВІ ОЧКИ ЗА МІСЦЕ
// ═══════════════════════════════════════════════════════════════

/**
 * Таблиця для ТОП-100: від +100 за перше місце до +80 за соте.
 *
 * Уточнення до вихідного задуму: «1→100, 2→99, …, 100→80» буквально
 * несумісне — на 100 місць припадає лише 20 очок різниці. Тому перша
 * десятка отримує рівно −1 за місце (100…91, як і задумано), а місця
 * 11–100 плавно спадають з 90 до 80. Обидві межі зі специфікації
 * збережені, а найцінніша частина таблиці — верхівка — лишається
 * роздільною.
 */
function rpForRank(rank) {
  if (rank <= 10) return 101 - rank;          // 1→100 … 10→91
  if (rank <= 100) return 90 - Math.round((10 * (rank - 11)) / 89); // 11→90 … 100→80
  return null;
}

/** Пороги для тих, хто не потрапив у ТОП-100. */
const PERCENTILE_TIERS = [
  { maxPercentile: 0.05, rp: 60, key: 'top5' },
  { maxPercentile: 0.10, rp: 50, key: 'top10' },
  { maxPercentile: 0.20, rp: 40, key: 'top20' },
  { maxPercentile: 0.50, rp: 20, key: 'top50' },
  { maxPercentile: 1.00, rp: 5, key: 'participant' },
];

/**
 * Мінімальний розмір поля, за якого діє елітна таблиця ТОП-100.
 *
 * Навіщо: якщо того дня грали 12 людей, усі 12 формально «у ТОП-100» і
 * кожен отримує 89–100 RP. За тиждень уся спільнота опиняється в Diamond,
 * і ліги втрачають сенс. Тому за малого поля таблиця місць звужується
 * пропорційно, а решта отримує очки за відсотком.
 *
 * 0 вимикає захист і повертає буквальну поведінку зі специфікації.
 */
const MIN_FIELD_FOR_TOP100 = Number(process.env.PLOSHA_RP_MIN_FIELD ?? 100);

/**
 * Скільки місць отримують нагороду за таблицею ТОП-100.
 * За великого поля — усі 100; за малого — чверть поля, але не менше трьох.
 */
function eliteSlots(fieldSize) {
  if (!MIN_FIELD_FOR_TOP100 || fieldSize >= MIN_FIELD_FOR_TOP100) return 100;
  return Math.max(3, Math.ceil(fieldSize * 0.25));
}

/**
 * Скільки RP дає місце `rank` у полі з `fieldSize` учасників.
 *
 * @returns {{rp:number, tier:string, rank:number, fieldSize:number, percentile:number}}
 */
function rpForPlacement(rank, fieldSize) {
  const size = Math.max(1, fieldSize);
  const place = Math.max(1, Math.min(size, rank));
  const percentile = place / size;
  const slots = eliteSlots(size);

  if (place <= slots) {
    const rp = rpForRank(place);
    if (rp != null) {
      return { rp, tier: 'top100', rank: place, fieldSize: size, percentile };
    }
  }

  for (const tier of PERCENTILE_TIERS) {
    if (percentile <= tier.maxPercentile) {
      return { rp: tier.rp, tier: tier.key, rank: place, fieldSize: size, percentile };
    }
  }
  return { rp: 5, tier: 'participant', rank: place, fieldSize: size, percentile };
}

// ═══════════════════════════════════════════════════════════════
// ДЖЕРЕЛА RP
// ═══════════════════════════════════════════════════════════════

/**
 * Кланова подія: місце клану перетворюється на RP кожному учаснику,
 * але з коефіцієнтом особистого внеску — інакше пасивний склад
 * великого клану отримував би стільки ж, скільки ті, хто малював.
 */
function rpForBattlePlacement(rank, clanCount, contributionShare) {
  const base = rpForPlacement(rank, Math.max(clanCount, 1)).rp;
  // Той, хто не зробив жодного мазка, отримує лише чверть; активний — усе.
  const factor = 0.25 + 0.75 * Math.min(1, Math.max(0, contributionShare));
  return Math.max(1, Math.round(base * factor));
}

/**
 * Ранкова PvP-гра. Тут поле — самі учасники матчу, тож таблиця місць
 * зі щоденного виклику не годиться: за перемогу над одним суперником
 * не можна давати ті самі 100 RP, що за перше місце у світі.
 */
const PVP_RP = [25, 15, 10, 7, 6, 5];

/**
 * Гра з ботом дає 65% від суми за гру з людиною.
 *
 * Раніше бот не давав рейтингу взагалі. Нуль простіший, але це найгірше
 * з можливого для гравця, якому нема з ким зіграти: увечері в лобі
 * порожньо, і єдиний доступний режим виявляється безглуздим. Часткова,
 * свідомо занижена винагорода лишає сенс грати й не робить бота
 * вигіднішим за людину: 65% від 25 — це 16 RP, тобто перемога над ботом
 * ледве перевищує програш живому супернику (15 RP).
 *
 * Другий запобіжник від фарму — PVP_DAILY_CAP нижче: він рахує всі
 * PvP-очки за добу разом, тож ботом стелю не обійти.
 */
const BOT_MATCH_FACTOR = 0.65;

function rpForPvpPlacement(rank, players, { botMatch = false } = {}) {
  // Матч із ботом — це теж двоє за столом, просто один із них не людина.
  const field = botMatch ? Math.max(2, players) : players;
  if (field < 2) return 0;
  const base = PVP_RP[Math.min(rank - 1, PVP_RP.length - 1)];
  // Перемога над більшою кількістю суперників вартує трохи більше.
  const scale = 1 + Math.min(0.5, (field - 2) * 0.1);
  return Math.max(1, Math.round(base * scale * (botMatch ? BOT_MATCH_FACTOR : 1)));
}

/** Денна стеля RP з PvP: інакше рейтинг фармиться кількістю матчів. */
const PVP_DAILY_CAP = Number(process.env.PLOSHA_PVP_DAILY_CAP || 150);

// ═══════════════════════════════════════════════════════════════
// СЕЗОНИ
// ═══════════════════════════════════════════════════════════════

/**
 * Сезон — квартал. Ліги без скидання втрачають сенс: за пару років
 * усі опиняються в Legend і таблиця перестає щось означати.
 * Життєвий рейтинг (lifetimeRp) при цьому зберігається назавжди.
 */
function seasonKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const q = Math.floor(date.getUTCMonth() / 3) + 1;
  return `${y}-Q${q}`;
}

function seasonBounds(key) {
  const [y, q] = key.split('-Q').map(Number);
  const startMonth = (q - 1) * 3;
  return {
    startsAt: Date.UTC(y, startMonth, 1),
    endsAt: Date.UTC(y, startMonth + 3, 1),
  };
}

module.exports = {
  LEAGUES,
  LEAGUE_BY_ID,
  PERCENTILE_TIERS,
  PVP_DAILY_CAP,
  BOT_MATCH_FACTOR,
  MIN_FIELD_FOR_TOP100,
  leagueFor,
  leagueIndex,
  leagueProgress,
  rpForRank,
  rpForPlacement,
  rpForBattlePlacement,
  rpForPvpPlacement,
  eliteSlots,
  seasonKey,
  seasonBounds,
};
