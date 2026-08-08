'use strict';
/**
 * СВІТОВИЙ РЕЙТИНГ: підбиття підсумків доби, ліги, таблиці.
 *
 * Тут живе стан, якого немає в rating.js: нарахування RP, щотижневе
 * підвищення ліг, знімки денних таблиць і запити «ТОП світу / країни /
 * друзів».
 *
 * ── ЧОМУ ОЧКИ НАРАХОВУЮТЬСЯ НЕ ОДРАЗУ ────────────────────────────
 * Місце в таблиці відоме лише тоді, коли доба завершилась: гравець, який
 * зіграв о 9 ранку, не знає, скільки людей обійдуть його до півночі.
 * Тому протягом доби показується ПОПЕРЕДНЯ оцінка за поточним місцем,
 * а остаточні RP нараховуються під час закриття доби — одним пакетом,
 * ідемпотентно.
 */

const crypto = require('crypto');
const store = require('./store');
const profiles = require('./profiles');
const clans = require('./clans');
const rating = require('./rating');
const { utcDayKey, utcWeekKey } = require('./rng');

const FRIEND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без 0/O/1/I
const FRIEND_CODE_LEN = 6;
const MAX_FRIENDS = 200;

// Компактний список країн для вибору у профілі. Геолокації за IP немає
// і не буде — база GeoIP це окрема залежність із ліцензією, тож країну
// гравець обирає сам, а підказка береться з Accept-Language.
const COUNTRIES = [
  ['UA', '🇺🇦'], ['PL', '🇵🇱'], ['DE', '🇩🇪'], ['US', '🇺🇸'], ['GB', '🇬🇧'],
  ['CA', '🇨🇦'], ['FR', '🇫🇷'], ['IT', '🇮🇹'], ['ES', '🇪🇸'], ['NL', '🇳🇱'],
  ['CZ', '🇨🇿'], ['SK', '🇸🇰'], ['RO', '🇷🇴'], ['HU', '🇭🇺'], ['LT', '🇱🇹'],
  ['LV', '🇱🇻'], ['EE', '🇪🇪'], ['SE', '🇸🇪'], ['NO', '🇳🇴'], ['FI', '🇫🇮'],
  ['DK', '🇩🇰'], ['PT', '🇵🇹'], ['AT', '🇦🇹'], ['CH', '🇨🇭'], ['BE', '🇧🇪'],
  ['IE', '🇮🇪'], ['GR', '🇬🇷'], ['BG', '🇧🇬'], ['HR', '🇭🇷'], ['SI', '🇸🇮'],
  ['RS', '🇷🇸'], ['TR', '🇹🇷'], ['IL', '🇮🇱'], ['AE', '🇦🇪'], ['IN', '🇮🇳'],
  ['JP', '🇯🇵'], ['KR', '🇰🇷'], ['CN', '🇨🇳'], ['AU', '🇦🇺'], ['NZ', '🇳🇿'],
  ['BR', '🇧🇷'], ['AR', '🇦🇷'], ['MX', '🇲🇽'], ['CL', '🇨🇱'], ['ZA', '🇿🇦'],
  ['GE', '🇬🇪'], ['KZ', '🇰🇿'], ['MD', '🇲🇩'], ['AZ', '🇦🇿'], ['AM', '🇦🇲'],
];
const COUNTRY_SET = new Map(COUNTRIES);

function isValidCountry(code) {
  return typeof code === 'string' && COUNTRY_SET.has(code.toUpperCase());
}

function countryFlag(code) {
  return COUNTRY_SET.get(String(code || '').toUpperCase()) || '🏳️';
}

// ═══════════════════════════════════════════════════════════════
// МІГРАЦІЯ ПРОФІЛЮ
// ═══════════════════════════════════════════════════════════════

/**
 * Лінива міграція: профілі, створені до появи ліг, дістають нові поля
 * при першому зверненні. Так не потрібен окремий скрипт міграції,
 * і стара база піднімається без правок.
 */
function ensureRatingFields(profile) {
  if (!profile) return null;
  let changed = false;
  const season = rating.seasonKey();

  if (profile.seasonKey !== season) {
    // Новий сезон: очки обнуляються, ліга рахується заново.
    // Життєвий рейтинг лишається назавжди.
    if (profile.seasonKey) {
      profile.lastSeason = { key: profile.seasonKey, rp: profile.seasonRp || 0, league: profile.league };
    }
    profile.seasonKey = season;
    profile.seasonRp = 0;
    profile.league = 'bronze';
    changed = true;
  }
  if (typeof profile.lifetimeRp !== 'number') {
    profile.lifetimeRp = 0;
    changed = true;
  }
  if (typeof profile.seasonRp !== 'number') {
    profile.seasonRp = 0;
    changed = true;
  }
  if (!profile.league) {
    profile.league = 'bronze';
    changed = true;
  }
  if (!profile.bestLeague) {
    profile.bestLeague = profile.league;
    changed = true;
  }
  if (!profile.friendCode) {
    profile.friendCode = generateFriendCode();
    changed = true;
  }
  if (!Array.isArray(profile.friends)) {
    profile.friends = [];
    changed = true;
  }
  if (profile.country === undefined) {
    profile.country = null;
    changed = true;
  }
  if (changed) store.save();
  return profile;
}

function generateFriendCode() {
  const db = store.get();
  for (let attempt = 0; attempt < 60; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(FRIEND_CODE_LEN);
    for (let i = 0; i < FRIEND_CODE_LEN; i++) {
      code += FRIEND_CODE_ALPHABET[bytes[i] % FRIEND_CODE_ALPHABET.length];
    }
    const taken = Object.values(db.profiles).some((p) => p.friendCode === code);
    if (!taken) return code;
  }
  // Практично недосяжно, але краще повернути щось унікальне, ніж кинути.
  return crypto.randomUUID().slice(0, FRIEND_CODE_LEN).toUpperCase();
}

// ═══════════════════════════════════════════════════════════════
// НАРАХУВАННЯ RP
// ═══════════════════════════════════════════════════════════════

/**
 * Центральна точка нарахування. Усі джерела RP проходять тут, тож
 * сезонний облік і журнал в одному місці.
 */
function awardRp(profileId, amount, source, meta = {}) {
  const profile = ensureRatingFields(profiles.getById(profileId));
  if (!profile || !amount) return null;

  profile.seasonRp = Math.max(0, (profile.seasonRp || 0) + amount);
  profile.lifetimeRp = Math.max(0, (profile.lifetimeRp || 0) + amount);
  // rating лишається дзеркалом життєвих очок: на нього спираються
  // сортування складу клану й старі екрани.
  profile.rating = profile.lifetimeRp;

  if (!profile.rpLog) profile.rpLog = [];
  profile.rpLog.unshift({ amount, source, at: Date.now(), ...meta });
  profile.rpLog = profile.rpLog.slice(0, 50);

  store.save();
  return profile;
}

/** Скільки RP з PvP гравець уже отримав сьогодні — для денної стелі. */
function pvpRpToday(profile) {
  const today = utcDayKey();
  if (profile.pvpRpDate !== today) return 0;
  return profile.pvpRpToday || 0;
}

/**
 * @param {boolean} opts.botMatch гра проти комп'ютера — 65% від суми.
 *   Стеля PVP_DAILY_CAP спільна з людськими матчами навмисно: інакше
 *   бот став би обхідним шляхом до нескінченного фарму, і занижений
 *   коефіцієнт нічого б не стримував.
 */
function awardPvpRp(profileId, rank, players, { botMatch = false } = {}) {
  const profile = ensureRatingFields(profiles.getById(profileId));
  if (!profile) return 0;

  const gain = rating.rpForPvpPlacement(rank, players, { botMatch });
  if (gain <= 0) return 0;

  const today = utcDayKey();
  if (profile.pvpRpDate !== today) {
    profile.pvpRpDate = today;
    profile.pvpRpToday = 0;
  }
  const room = Math.max(0, rating.PVP_DAILY_CAP - profile.pvpRpToday);
  const actual = Math.min(gain, room);
  if (actual <= 0) return 0;

  profile.pvpRpToday += actual;
  awardRp(profileId, actual, 'pvp', { rank, players, botMatch, capped: actual < gain });
  return actual;
}

// ═══════════════════════════════════════════════════════════════
// ЗАКРИТТЯ ДОБИ
// ═══════════════════════════════════════════════════════════════

/**
 * Підбиває підсумки доби: ранжує таблицю щоденного виклику, нараховує
 * RP за місцем і зберігає знімок.
 *
 * Ідемпотентна: повторний виклик нічого не змінює. Це критично, бо
 * функція викликається і за таймером, і при запиті таблиць.
 */
function closeDay(dateKey) {
  const db = store.get();
  if (db.dailyResults[dateKey]) return db.dailyResults[dateKey];

  const day = db.daily[dateKey];
  const entries = day ? Object.values(day.entries) : [];

  // Порядок такий самий, як у живій таблиці: бал, потім час подання.
  const sorted = entries.sort((a, b) => b.score - a.score || a.at - b.at);
  const fieldSize = sorted.length;

  // Клановий рейтинг набігає з очок учасників — пакетом, щоб не смикати
  // сховище на кожного гравця окремо.
  const clanGain = new Map();

  const table = sorted.map((entry, i) => {
    const rank = i + 1;
    const award = rating.rpForPlacement(rank, fieldSize);
    const profile = ensureRatingFields(profiles.getById(entry.profileId));
    if (profile) {
      awardRp(entry.profileId, award.rp, 'daily', { dateKey, rank, fieldSize, tier: award.tier });
      if (profile.clanId) {
        clanGain.set(profile.clanId, (clanGain.get(profile.clanId) || 0) + award.rp);
      }
    }
    return {
      rank,
      profileId: entry.profileId,
      name: entry.name,
      score: entry.score,
      coverage: entry.breakdown?.coverage ?? 0,
      perfect: !!entry.breakdown?.perfect,
      clanId: entry.clanId || null,
      country: profile?.country || null,
      rp: award.rp,
      tier: award.tier,
    };
  });

  for (const [clanId, gain] of clanGain) {
    clans.addRating(clanId, Math.round(gain * 0.25));
  }

  const result = {
    dateKey,
    closedAt: Date.now(),
    fieldSize,
    table: table.slice(0, 500), // знімок для історії; повний список не потрібен
  };
  db.dailyResults[dateKey] = result;
  store.save();
  return result;
}

/** Закриває всі доби, які вже минули, але ще не підбиті. */
function closePendingDays() {
  const db = store.get();
  const today = utcDayKey();
  const closed = [];
  for (const dateKey of Object.keys(db.daily)) {
    if (dateKey >= today) continue;
    if (db.dailyResults[dateKey]) continue;
    closeDay(dateKey);
    closed.push(dateKey);
  }
  return closed;
}

/**
 * Попередня оцінка RP за поточним місцем — щоб гравець одразу бачив,
 * на що претендує, не чекаючи півночі.
 */
function provisionalRp(dateKey, profileId) {
  const db = store.get();
  const day = db.daily[dateKey];
  if (!day || !day.entries[profileId]) return null;
  const sorted = Object.values(day.entries).sort((a, b) => b.score - a.score || a.at - b.at);
  const rank = sorted.findIndex((e) => e.profileId === profileId) + 1;
  if (rank <= 0) return null;
  const award = rating.rpForPlacement(rank, sorted.length);
  return { ...award, provisional: true, closed: !!db.dailyResults[dateKey] };
}

// ═══════════════════════════════════════════════════════════════
// ЩОТИЖНЕВЕ ПІДВИЩЕННЯ ЛІГ
// ═══════════════════════════════════════════════════════════════

/**
 * Ліга оновлюється не миттєво, а раз на тиждень — саме так це задумано.
 * Між перерахунками гравець бачить поточну лігу й «очікувану», тож
 * прогрес усе одно відчутний, але сама подія підвищення лишається
 * подією, а не безшумною зміною числа.
 *
 * Ідемпотентна за ключем тижня.
 */
function runWeeklyPromotion(weekKey = utcWeekKey()) {
  const db = store.get();
  if (!db.leagueWeeks) db.leagueWeeks = {};
  if (db.leagueWeeks[weekKey]) return db.leagueWeeks[weekKey];

  const promotions = [];
  for (const profile of Object.values(db.profiles)) {
    if (!profile.accountId) continue; // гості поза лігами
    ensureRatingFields(profile);
    const target = rating.leagueFor(profile.seasonRp);
    if (target.id === profile.league) continue;

    const from = profile.league;
    profile.league = target.id;
    profile.leagueSince = Date.now();
    if (rating.leagueIndex(target.id) > rating.leagueIndex(profile.bestLeague || 'bronze')) {
      profile.bestLeague = target.id;
    }
    // Позначку показуємо один раз при наступному заході в гру.
    profile.pendingPromotion = { from, to: target.id, weekKey, at: Date.now() };
    promotions.push({ profileId: profile.id, from, to: target.id });
  }

  db.leagueWeeks[weekKey] = { weekKey, at: Date.now(), promotions: promotions.length };
  store.save();
  return db.leagueWeeks[weekKey];
}

/** Забирає позначку про підвищення після того, як гравець її побачив. */
function acknowledgePromotion(profileId) {
  const profile = profiles.getById(profileId);
  if (!profile || !profile.pendingPromotion) return null;
  const promo = profile.pendingPromotion;
  delete profile.pendingPromotion;
  store.save();
  return promo;
}

// ═══════════════════════════════════════════════════════════════
// ТАБЛИЦІ
// ═══════════════════════════════════════════════════════════════

function rankRow(profile, rank) {
  const db = store.get();
  const clan = profile.clanId ? db.clans[profile.clanId] : null;
  const league = rating.leagueFor(profile.seasonRp || 0);
  return {
    rank,
    profileId: profile.id,
    name: profile.name,
    seasonRp: profile.seasonRp || 0,
    lifetimeRp: profile.lifetimeRp || 0,
    league: profile.league || league.id,
    leagueIcon: (rating.LEAGUE_BY_ID.get(profile.league) || league).icon,
    country: profile.country || null,
    countryFlag: profile.country ? countryFlag(profile.country) : null,
    clanTag: clan ? clan.tag : null,
    // Обличчя клану — аватарка; емодзі лишається в подачі під майбутні
    // реакції, але таблиця вже малює саме значок.
    clanAvatar: clan ? clans.avatarFor(clan) : null,
    clanEmoji: clan ? clan.emoji : null,
    dailyStreak: profile.dailyStreak || 0,
  };
}

/** Усі, хто має акаунт і хоч якісь очки цього сезону. */
function rankedProfiles() {
  const db = store.get();
  return Object.values(db.profiles)
    .filter((p) => p.accountId)
    .map((p) => ensureRatingFields(p))
    .sort((a, b) => (b.seasonRp || 0) - (a.seasonRp || 0) || (b.lifetimeRp || 0) - (a.lifetimeRp || 0));
}

/**
 * @param {object} opts { scope: 'world'|'country'|'friends', country, viewerId, limit }
 */
function leaderboard({ scope = 'world', country = null, viewerId = null, limit = 100 } = {}) {
  const viewer = viewerId ? ensureRatingFields(profiles.getById(viewerId)) : null;
  let pool = rankedProfiles();

  if (scope === 'country') {
    const code = (country || viewer?.country || '').toUpperCase();
    if (!code) return { scope, country: null, total: 0, top: [], you: null };
    pool = pool.filter((p) => (p.country || '').toUpperCase() === code);
  } else if (scope === 'friends') {
    if (!viewer) return { scope, total: 0, top: [], you: null };
    // Друзі + сам гравець: таблиця з однією людиною безглузда.
    const allowed = new Set([viewer.id, ...(viewer.friends || [])]);
    pool = pool.filter((p) => allowed.has(p.id));
  }

  const top = pool.slice(0, limit).map((p, i) => rankRow(p, i + 1));
  let you = null;
  if (viewer) {
    const idx = pool.findIndex((p) => p.id === viewer.id);
    if (idx >= 0) {
      you = {
        ...rankRow(viewer, idx + 1),
        percentile: Math.round(((pool.length - idx) / pool.length) * 100),
        total: pool.length,
      };
    }
  }

  return {
    scope,
    country: scope === 'country' ? (country || viewer?.country || null) : null,
    season: rating.seasonKey(),
    total: pool.length,
    top,
    you,
  };
}

/** Скільки гравців у кожній лізі — для наочності шкали. */
function leagueDistribution() {
  const pool = rankedProfiles();
  const counts = new Map(rating.LEAGUES.map((l) => [l.id, 0]));
  for (const p of pool) {
    const id = p.league || 'bronze';
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return rating.LEAGUES.map((l) => ({ ...l, count: counts.get(l.id) || 0 }));
}

// ═══════════════════════════════════════════════════════════════
// ДРУЗІ
// ═══════════════════════════════════════════════════════════════

/**
 * Односторонній підпис: додавання в друзі не потребує підтвердження,
 * бо це лише фільтр публічної таблиці — жодних приватних даних воно
 * не відкриває, а взаємні запити ускладнили б головний сценарій
 * («покажи, як я на фоні знайомих»).
 */
function addFriend(profileId, friendCode) {
  const db = store.get();
  const me = ensureRatingFields(profiles.getById(profileId));
  if (!me) return { error: 'Профіль не знайдено' };
  if (!me.accountId) return { error: 'Для списку друзів потрібен акаунт' };

  const code = String(friendCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== FRIEND_CODE_LEN) return { error: 'Код друга — 6 символів' };
  if (code === me.friendCode) return { error: 'Це твій власний код' };

  const target = Object.values(db.profiles).find((p) => p.friendCode === code && p.accountId);
  if (!target) return { error: 'Гравця з таким кодом не знайдено' };
  if (me.friends.includes(target.id)) return { error: 'Уже у твоєму списку' };
  if (me.friends.length >= MAX_FRIENDS) return { error: 'Список друзів заповнений' };

  me.friends.push(target.id);
  store.save();
  return { friend: publicFriend(target) };
}

function removeFriend(profileId, friendId) {
  const me = ensureRatingFields(profiles.getById(profileId));
  if (!me) return { error: 'Профіль не знайдено' };
  const before = me.friends.length;
  me.friends = me.friends.filter((id) => id !== friendId);
  if (me.friends.length === before) return { error: 'Такого друга немає у списку' };
  store.save();
  return { ok: true };
}

function publicFriend(profile) {
  const league = rating.leagueFor(profile.seasonRp || 0);
  return {
    id: profile.id,
    name: profile.name,
    seasonRp: profile.seasonRp || 0,
    league: profile.league || league.id,
    leagueIcon: (rating.LEAGUE_BY_ID.get(profile.league) || league).icon,
    country: profile.country || null,
    countryFlag: profile.country ? countryFlag(profile.country) : null,
  };
}

function listFriends(profileId) {
  const me = ensureRatingFields(profiles.getById(profileId));
  if (!me) return [];
  return me.friends
    .map((id) => profiles.getById(id))
    .filter(Boolean)
    .map((p) => publicFriend(ensureRatingFields(p)))
    .sort((a, b) => b.seasonRp - a.seasonRp);
}

function setCountry(profileId, code) {
  const me = ensureRatingFields(profiles.getById(profileId));
  if (!me) return { error: 'Профіль не знайдено' };
  if (code === null || code === '') {
    me.country = null;
    store.save();
    return { country: null };
  }
  if (!isValidCountry(code)) return { error: 'Невідома країна' };
  me.country = code.toUpperCase();
  store.save();
  return { country: me.country };
}

/** Підказка країни з Accept-Language — лише як початкове значення. */
function guessCountry(acceptLanguage) {
  if (!acceptLanguage) return null;
  const m = String(acceptLanguage).match(/[a-z]{2,3}-([A-Z]{2})/);
  if (m && isValidCountry(m[1])) return m[1];
  const lang = String(acceptLanguage).slice(0, 2).toLowerCase();
  const byLang = { uk: 'UA', pl: 'PL', de: 'DE', cs: 'CZ', sk: 'SK', ro: 'RO', hu: 'HU' };
  return byLang[lang] || null;
}

// ═══════════════════════════════════════════════════════════════
// ПОДАННЯ ДЛЯ КЛІЄНТА
// ═══════════════════════════════════════════════════════════════
function ratingSummary(profileId) {
  const profile = ensureRatingFields(profiles.getById(profileId));
  if (!profile) return null;
  const progress = rating.leagueProgress(profile.seasonRp);
  const currentLeague = rating.LEAGUE_BY_ID.get(profile.league) || progress.current;
  // «Очікувана» ліга — та, у якій гравець опиниться на найближчому
  // тижневому перерахунку. Без неї накопичення RP виглядає безрезультатним.
  const projected = progress.current;

  return {
    season: profile.seasonKey,
    seasonRp: profile.seasonRp || 0,
    lifetimeRp: profile.lifetimeRp || 0,
    league: {
      id: currentLeague.id,
      icon: currentLeague.icon,
      name: currentLeague.name,
    },
    projectedLeague: projected.id !== currentLeague.id
      ? { id: projected.id, icon: projected.icon, name: projected.name }
      : null,
    nextLeague: progress.next
      ? { id: progress.next.id, icon: progress.next.icon, name: progress.next.name, min: progress.next.min }
      : null,
    toNext: progress.toNext,
    progress: Math.round(progress.progress * 1000) / 1000,
    bestLeague: profile.bestLeague || currentLeague.id,
    country: profile.country || null,
    countryFlag: profile.country ? countryFlag(profile.country) : null,
    friendCode: profile.friendCode,
    friendCount: (profile.friends || []).length,
    pendingPromotion: profile.pendingPromotion || null,
    recentRp: (profile.rpLog || []).slice(0, 12),
    nextPromotionAt: nextWeeklyRolloverMs(),
  };
}

/** Опівніч UTC найближчого понеділка — коли відбудеться підвищення. */
function nextWeeklyRolloverMs(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;         // 1 = понеділок … 7 = неділя
  return d.getTime() + (8 - day) * 86400000;
}

module.exports = {
  COUNTRIES,
  MAX_FRIENDS,
  ensureRatingFields,
  awardRp,
  awardPvpRp,
  pvpRpToday,
  closeDay,
  closePendingDays,
  provisionalRp,
  runWeeklyPromotion,
  acknowledgePromotion,
  leaderboard,
  leagueDistribution,
  addFriend,
  removeFriend,
  listFriends,
  setCountry,
  guessCountry,
  isValidCountry,
  countryFlag,
  ratingSummary,
  nextWeeklyRolloverMs,
};
