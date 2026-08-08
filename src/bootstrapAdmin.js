'use strict';
/**
 * ПОЧАТКОВИЙ АДМІНІСТРАТОР.
 *
 * Підтвердження пошти з проєкту прибрано, тож акаунт адміна більше не
 * можна «підтвердити». Замість цього він створюється сервером на старті:
 * акаунт існує ще до того, як хтось узагалі відкрив гру.
 *
 * ── НАВІЩО ЦЕ ВЗАГАЛІ ────────────────────────────────────────────
 * Доступ до адмінки дає сам факт володіння адресою зі списку
 * PLOSHA_ADMIN_EMAILS. Поки такого акаунта немає, адреса вільна — і
 * будь-хто, хто її вгадає й зареєструється першим, стає адміністратором.
 * Раніше від цього рятувало підтвердження пошти. Тепер рятують дві речі:
 *
 *   1) цей модуль — займає адресу початкового адміна одразу на старті;
 *   2) `admin.isAdminEmail()` у `auth.register()` — не дає зареєструвати
 *      жодну адресу зі списку адміністраторів.
 *
 * ── ЯК ДОДАТИ СПРАВЖНЬОГО АДМІНА ПІЗНІШЕ ─────────────────────────
 * Порядок важливий і навмисно саме такий:
 *
 *   1. Людина реєструється в грі як звичайний гравець.
 *   2. Тільки ПОТІМ її адресу додають у PLOSHA_ADMIN_EMAILS і сервер
 *      перезапускають.
 *
 * Навпаки не вийде: щойно адреса потрапила до списку, зареєструватися на
 * неї вже неможливо. Це і є захист — але він означає, що адресу треба
 * додавати до списку саме тоді, коли акаунт уже належить потрібній людині.
 *
 * ── ПРО ПАРОЛЬ ЗА ЗАМОВЧУВАННЯМ ──────────────────────────────────
 * `admin/admin` — це зручність для локальної розробки, і нічого більше.
 * У продакшні такий акаунт означає, що адмінка відкрита всім, хто
 * здогадається спробувати найочевиднішу пару у світі. Тому в продакшні
 * сервер відмовляється створювати адміна з дефолтним паролем і голосно
 * пояснює, що зробити. Це свідомий вибір «краще без адмінки, ніж з
 * чужою адмінкою».
 */

const crypto = require('crypto');
const store = require('./store');
const auth = require('./auth');
const profiles = require('./profiles');

const DEFAULT_EMAIL = 'admin@gmail.com';
const DEFAULT_LOGIN = 'admin';
const DEFAULT_PASSWORD = 'admin';

function config() {
  return {
    email: auth.normalizeEmail(process.env.PLOSHA_ADMIN_EMAIL || DEFAULT_EMAIL),
    login: (process.env.PLOSHA_ADMIN_LOGIN || DEFAULT_LOGIN).trim().toLowerCase(),
    password: process.env.PLOSHA_ADMIN_PASSWORD || DEFAULT_PASSWORD,
    // Порожній рядок вимикає початкового адміна повністю — знадобиться,
    // коли справжні адміни вже заведені й «дефолтний» більше не потрібен.
    enabled: (process.env.PLOSHA_ADMIN_EMAIL ?? DEFAULT_EMAIL) !== '',
  };
}

function usesDefaultPassword() {
  return config().password === DEFAULT_PASSWORD;
}

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

/**
 * Створює акаунт початкового адміністратора, якщо його ще немає.
 *
 * Ідемпотентна: на кожному наступному старті знаходить наявний акаунт і
 * нічого не змінює. Пароль НЕ перезаписується — інакше адмін, який його
 * змінив, отримував би дефолтний назад після кожного перезапуску.
 *
 * @returns {Promise<{created:boolean, skipped?:string, email?:string}>}
 */
async function ensureBootstrapAdmin() {
  const cfg = config();
  if (!cfg.enabled) return { created: false, skipped: 'disabled' };

  const db = store.get();
  const existingId = db.emailIndex[cfg.email];
  if (existingId && db.accounts[existingId]) {
    return { created: false, skipped: 'exists', email: cfg.email };
  }

  // ── Запобіжник продакшну ──────────────────────────────────────
  // Пускати `admin/admin` у мережу не можна навіть один раз: адмінка дає
  // підміну щоденної головоломки для всіх гравців світу.
  if (isProduction() && usesDefaultPassword()) {
    console.error('');
    console.error('   ⛔  Початкового адміністратора НЕ створено.');
    console.error(`      NODE_ENV=production, а пароль лишився дефолтним ("${DEFAULT_PASSWORD}").`);
    console.error('      Це відкрило б адмінку кожному, хто спробує найочевиднішу пару у світі.');
    console.error('');
    console.error('      Задай PLOSHA_ADMIN_PASSWORD (мінімум 8 символів) і перезапусти.');
    console.error('      Або, якщо адмін уже існує, прибери PLOSHA_ADMIN_EMAIL.');
    console.error('');
    return { created: false, skipped: 'weak_password_in_production' };
  }

  const profile = profiles.createProfile(cfg.login);
  const accountId = crypto.randomUUID();
  const now = Date.now();

  // Хешуємо напряму, а не через auth.register(): у register() діють
  // правила довжини й «пароль не має містити пошту», під які дефолтний
  // `admin` навмисно не підходить. Реєстрацію на цю адресу при цьому
  // однаково закрито — див. isAdminEmail() в auth.register().
  db.accounts[accountId] = {
    id: accountId,
    profileId: profile.id,
    email: cfg.email,
    passwordHash: await auth.hashPassword(cfg.password),
    createdAt: now,
    lastLoginAt: null,
    registrationIp: null,
    passwordChangedAt: now,
    bootstrapAdmin: true,
  };
  db.emailIndex[cfg.email] = accountId;

  profile.accountId = accountId;
  profile.isGuest = false;
  if (profile.token) {
    delete db.tokenIndex[profile.token];
    delete profile.token;
  }
  store.save();

  return { created: true, email: cfg.email, login: cfg.login };
}

/** Рядок для стартового логу — щоб стан адмінки було видно одразу. */
function describe(result) {
  const cfg = config();
  if (!cfg.enabled) return 'початкового адміна вимкнено (PLOSHA_ADMIN_EMAIL порожній)';
  if (result?.skipped === 'weak_password_in_production') {
    return '⛔ НЕ створено — дефолтний пароль у продакшні (див. помилку вище)';
  }
  const who = `${cfg.email} (логін: ${cfg.login})`;
  const warn = usesDefaultPassword() && !isProduction()
    ? ' · ⚠️ пароль дефолтний — лише для локальної розробки'
    : '';
  return `${result?.created ? 'створено' : 'уже існує'}: ${who}${warn}`;
}

module.exports = {
  DEFAULT_EMAIL,
  DEFAULT_LOGIN,
  DEFAULT_PASSWORD,
  config,
  usesDefaultPassword,
  ensureBootstrapAdmin,
  describe,
};
