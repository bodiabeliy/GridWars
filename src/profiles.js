'use strict';
/**
 * Профілі гравців.
 *
 * Ідентифікація — довготривалий токен, який клієнт зберігає в localStorage.
 * Це не автентифікація: пароля немає, токен = ключ доступу. Для гри з
 * рейтингами й кланами цього достатньо, і воно не ставить бар'єр реєстрації
 * перед новим гравцем.
 *
 * Точка розширення: коли знадобляться реальні акаунти (OAuth, пошта),
 * замінюється лише resolveByToken і додається зв'язок profile.userId.
 */

const { randomUUID } = require('crypto');
const store = require('./store');
const { utcDayKey, utcDayNumber } = require('./rng');

const MAX_NAME = 20;

function sanitizeName(name) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return clean || 'Гравець';
}

function createProfile(name) {
  const db = store.get();
  const id = randomUUID();
  const token = randomUUID();
  const profile = {
    id,
    token,
    // Гість поки що безіменний власник прогресу: грати можна, але рейтингові
    // дії закриті, доки він не зареєструється. Тоді цей самий профіль
    // привʼязується до акаунта і весь прогрес переїжджає разом із ним.
    accountId: null,
    isGuest: true,
    name: sanitizeName(name),
    rating: 0,
    clanId: null,
    cosmetics: [],
    dailyStreak: 0,
    bestDailyStreak: 0,
    lastDailyDay: null,   // номер UTC-доби останньої зарахованої спроби
    dailyPlayed: 0,
    dailyBestScore: 0,
    pvpWins: 0,
    pvpGames: 0,
    battlePixels: 0,      // сумарний внесок у Pixel Art Battle
    createdAt: Date.now(),
  };
  db.profiles[id] = profile;
  db.tokenIndex[token] = id;
  store.save();
  return profile;
}

function getById(id) {
  return store.get().profiles[id] || null;
}

/**
 * Пошук за гостьовим токеном БЕЗ побічних ефектів.
 *
 * Потрібен там, де створювати профіль не можна — наприклад на WebSocket-
 * підписці: інакше кожне підключення власника акаунта (у якого гостьового
 * токена немає) плодило б сміттєвий профіль.
 */
function findByToken(token) {
  if (!token) return null;
  const db = store.get();
  const id = db.tokenIndex[token];
  return id ? db.profiles[id] || null : null;
}

/** Основна точка входу клієнта: токен -> профіль (створюється за потреби). */
function resolveByToken(token, fallbackName) {
  const db = store.get();
  if (token && db.tokenIndex[token]) {
    const profile = db.profiles[db.tokenIndex[token]];
    if (profile) {
      if (fallbackName && sanitizeName(fallbackName) !== profile.name) {
        profile.name = sanitizeName(fallbackName);
        store.save();
      }
      return profile;
    }
  }
  return createProfile(fallbackName);
}

function rename(profileId, name) {
  const profile = getById(profileId);
  if (!profile) return null;
  profile.name = sanitizeName(name);
  store.save();
  return profile;
}

function addRating(profileId, delta, reason) {
  const profile = getById(profileId);
  if (!profile) return null;
  profile.rating = Math.max(0, profile.rating + delta);
  if (!profile.ratingLog) profile.ratingLog = [];
  profile.ratingLog.unshift({ delta, reason, at: Date.now() });
  profile.ratingLog = profile.ratingLog.slice(0, 30);
  store.save();
  return profile;
}

function grantCosmetic(profileId, cosmeticId) {
  const profile = getById(profileId);
  if (!profile) return null;
  if (!profile.cosmetics.includes(cosmeticId)) {
    profile.cosmetics.push(cosmeticId);
    store.save();
  }
  return profile;
}

/**
 * Оновлення стріку щоденного виклику.
 * Грав учора -> стрік росте. Пропустив добу -> стрік скидається на 1.
 */
function registerDailyPlay(profileId, score) {
  const profile = getById(profileId);
  if (!profile) return null;
  const today = utcDayNumber();
  if (profile.lastDailyDay === today) {
    profile.dailyBestScore = Math.max(profile.dailyBestScore, score);
    store.save();
    return profile;
  }
  profile.dailyStreak = profile.lastDailyDay === today - 1 ? profile.dailyStreak + 1 : 1;
  profile.bestDailyStreak = Math.max(profile.bestDailyStreak, profile.dailyStreak);
  profile.lastDailyDay = today;
  profile.dailyPlayed += 1;
  profile.dailyBestScore = Math.max(profile.dailyBestScore, score);
  store.save();
  return profile;
}

/** Публічне подання — без токена, хешів і службових полів. */
function publicProfile(profile) {
  if (!profile) return null;
  const db = store.get();
  const clan = profile.clanId ? db.clans[profile.clanId] : null;
  const account = profile.accountId ? db.accounts[profile.accountId] : null;
  return {
    id: profile.id,
    name: profile.name,
    isGuest: !profile.accountId,
    email: account ? account.email : null,
    rating: profile.rating,
    // Ліга й сезонні очки живуть у rankings.js, але клієнту потрібні
    // всюди, де показується гравець, тож дублюємо їх у публічний профіль.
    seasonRp: profile.seasonRp || 0,
    lifetimeRp: profile.lifetimeRp || 0,
    league: profile.league || 'bronze',
    country: profile.country || null,
    friendCode: profile.friendCode || null,
    cosmetics: profile.cosmetics,
    dailyStreak: profile.dailyStreak,
    bestDailyStreak: profile.bestDailyStreak,
    dailyPlayed: profile.dailyPlayed,
    dailyBestScore: profile.dailyBestScore,
    battlePixels: profile.battlePixels,
    playedToday: profile.lastDailyDay === utcDayNumber(),
    // Обличчя клану — аватарка: профіль тягнеться в шапку, на хаб і в
    // кожен екран, тож значок мусить бути прямо тут. Емодзі лишається
    // полем подання, але вже як заготовка під реакції.
    //
    // Require ліниве не для швидкості, а через цикл: clans.js вимагає
    // profiles.js, тож звичайний require угорі файлу дав би порожній
    // обʼєкт.
    clan: clan
      ? {
          id: clan.id,
          tag: clan.tag,
          name: clan.name,
          avatar: require('./clans').avatarFor(clan),
          emoji: clan.emoji,
          color: clan.color,
        }
      : null,
  };
}

module.exports = {
  createProfile,
  getById,
  findByToken,
  resolveByToken,
  rename,
  addRating,
  grantCosmetic,
  registerDailyPlay,
  publicProfile,
  sanitizeName,
  utcDayKey,
};
