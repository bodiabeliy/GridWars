'use strict';
/**
 * ІНТЕРНАЦІОНАЛІЗАЦІЯ (серверна частина).
 *
 * Побудовано на i18next — тому самому, що й на клієнті. Один формат
 * словників на обидві сторони означає, що рядок можна перенести з
 * серверу в інтерфейс і назад, не переписуючи його.
 *
 * Сервер перекладає лише те, що сам породжує: повідомлення про помилки
 * валідації, назви ліг у листах тощо. Уся решта — на клієнті.
 *
 * ── ВИЗНАЧЕННЯ МОВИ ──────────────────────────────────────────────
 * Порядок: збережений вибір гравця → кука → Accept-Language → українська.
 * Явний вибір завжди сильніший за автовизначення: гравець, який
 * перемкнув мову, не має бачити, як вона стрибає назад на іншому
 * пристрої з іншими налаштуваннями браузера.
 */

const fs = require('fs');
const path = require('path');
const i18next = require('i18next');

const LOCALES_DIR = path.join(__dirname, '..', 'locales');
const DEFAULT_LANG = 'uk';
const COOKIE_NAME = 'plosha_lang';

/** Мови, які реально мають словники. Додати нову = покласти файл сюди. */
const SUPPORTED = ['uk', 'en'];

const LANGUAGE_META = {
  uk: { code: 'uk', name: 'Українська', flag: '🇺🇦' },
  en: { code: 'en', name: 'English', flag: '🇬🇧' },
};

/**
 * Словники лежать як locales/{мова}/{простір}.json і зливаються в один
 * об'єкт, де простір стає префіксом ключа: locales/uk/daily.json з полем
 * "submit" дає ключ `daily.submit`.
 *
 * Навіщо файл на простір, а не один великий: над різними екранами можна
 * працювати паралельно, не наступаючи одне одному на ноги, і кожен файл
 * лишається доступним для читання очима.
 */
function loadResources() {
  const resources = {};
  for (const lng of SUPPORTED) {
    const dir = path.join(LOCALES_DIR, lng);
    const translation = {};
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      console.error(`[i18n] Немає теки словників ${lng}:`, err.message);
    }
    for (const file of files) {
      const ns = path.basename(file, '.json');
      try {
        translation[ns] = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      } catch (err) {
        console.error(`[i18n] Пошкоджений ${lng}/${file}:`, err.message);
      }
    }
    resources[lng] = { translation };
  }
  return resources;
}

/** Перечитує словники з диска — зручно в розробці й у тестах. */
function reload() {
  init();
  const resources = loadResources();
  for (const lng of SUPPORTED) {
    i18next.addResourceBundle(lng, 'translation', resources[lng].translation, true, true);
  }
}

let ready = false;

function init() {
  if (ready) return i18next;
  i18next.init({
    lng: DEFAULT_LANG,
    fallbackLng: DEFAULT_LANG,
    supportedLngs: SUPPORTED,
    resources: loadResources(),
    interpolation: { escapeValue: false }, // екранує вже сам шар відображення
    returnEmptyString: false,
  });
  ready = true;
  return i18next;
}

/** Нормалізує будь-що на кшталт "en-GB" до підтримуваного коду. */
function normalize(lng) {
  if (!lng) return null;
  const base = String(lng).toLowerCase().split(/[-_]/)[0];
  return SUPPORTED.includes(base) ? base : null;
}

/** Розбирає Accept-Language з урахуванням ваг q. */
function fromAcceptLanguage(header) {
  if (!header) return null;
  const parts = String(header)
    .split(',')
    .map((chunk) => {
      const [tag, ...params] = chunk.trim().split(';');
      const q = params
        .map((p) => p.trim())
        .filter((p) => p.startsWith('q='))
        .map((p) => Number(p.slice(2)))[0];
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 1 };
    })
    .sort((a, b) => b.q - a.q);
  for (const { tag } of parts) {
    const norm = normalize(tag);
    if (norm) return norm;
  }
  return null;
}

/**
 * Мова запиту.
 * @param {object} req express-запит
 * @param {object} profile профіль гравця (може бути null)
 */
function resolveLanguage(req, profile) {
  return (
    normalize(profile?.lang) ||
    normalize(readCookie(req, COOKIE_NAME)) ||
    fromAcceptLanguage(req?.get?.('accept-language')) ||
    DEFAULT_LANG
  );
}

function readCookie(req, name) {
  const header = req?.get?.('cookie');
  if (!header) return null;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/** Перекладач, прив'язаний до мови. */
function translator(lng) {
  init();
  const lang = normalize(lng) || DEFAULT_LANG;
  return (key, vars) => i18next.t(key, { lng: lang, ...vars });
}

function t(key, lng, vars) {
  return translator(lng)(key, vars);
}

/** Словник цілком — його клієнт вантажить одним запитом. */
function bundle(lng) {
  init();
  const lang = normalize(lng) || DEFAULT_LANG;
  return i18next.getResourceBundle(lang, 'translation') || {};
}

function languages() {
  return SUPPORTED.map((code) => LANGUAGE_META[code]);
}

function isSupported(lng) {
  return !!normalize(lng);
}

function langCookie(lng, { secure = false } = {}) {
  // Не httpOnly: мову читає і клієнтський JS, щоб не блимати
  // початковим рендером не тією мовою.
  const bits = [`${COOKIE_NAME}=${encodeURIComponent(normalize(lng) || DEFAULT_LANG)}`];
  bits.push('Path=/', 'SameSite=Lax', `Max-Age=${365 * 86400}`);
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_LANG,
  SUPPORTED,
  LANGUAGE_META,
  init,
  reload,
  normalize,
  resolveLanguage,
  fromAcceptLanguage,
  translator,
  t,
  bundle,
  languages,
  isSupported,
  langCookie,
};
