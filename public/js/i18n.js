/**
 * ІНТЕРНАЦІОНАЛІЗАЦІЯ (клієнтська частина).
 *
 * Побудовано на i18next — тому самому, що й на сервері, тож формат
 * словників спільний. Сам i18next віддається з /vendor/i18next.js
 * (це файл із node_modules, змонтований сервером), а не з CDN: гра має
 * підніматися в закритому контурі й не залежати від чужої доступності.
 *
 * ── ПРО СИНХРОННИЙ t() ────────────────────────────────────────────
 * Усі екрани викликають t() під час рендеру, тому він мусить бути
 * синхронним. Словник вантажиться один раз під час старту, ДО першого
 * рендеру; якщо ключа немає, повертається сам ключ — так помилка видима
 * одразу, а не перетворюється на порожній рядок.
 */

import i18next from '/vendor/i18next.js';

const STORAGE_KEY = 'plosha.lang';
const COOKIE_NAME = 'plosha_lang';
const DEFAULT_LANG = 'uk';

let current = DEFAULT_LANG;
let ready = false;
let available = [{ code: 'uk', name: 'Українська', flag: '🇺🇦' }];
const listeners = new Set();

// ══════════════════════════════════════════════════════════════
// ПЕРЕКЛАД
// ══════════════════════════════════════════════════════════════

/**
 * @param {string} key   ключ виду 'daily.status.intro'
 * @param {object} vars  значення для підстановок {{var}}
 */
export function t(key, vars) {
  if (!ready) return key;
  const value = i18next.t(key, vars);
  return value === undefined || value === null ? key : String(value);
}

export function currentLang() {
  return current;
}

export function languages() {
  return available;
}

export function isReady() {
  return ready;
}

/** Підписка на зміну мови — щоб екрани перемалювались. */
export function onLanguageChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ
// ══════════════════════════════════════════════════════════════

function readCookie(name) {
  for (const part of document.cookie.split(';')) {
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

/**
 * Початкова мова: явний вибір гравця сильніший за все інше, далі кука
 * (її ставить сервер), далі мова браузера.
 */
function detectLanguage(supported) {
  const codes = new Set(supported.map((l) => l.code));
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved && codes.has(saved)) return saved;
  const cookie = readCookie(COOKIE_NAME);
  if (cookie && codes.has(cookie)) return cookie;
  for (const nav of navigator.languages || [navigator.language]) {
    const base = String(nav || '').toLowerCase().split('-')[0];
    if (codes.has(base)) return base;
  }
  return DEFAULT_LANG;
}

async function fetchBundle(lng) {
  const res = await fetch(`/api/locales/${encodeURIComponent(lng)}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`Словник ${lng}: ${res.status}`);
  const data = await res.json();
  return data.bundle || {};
}

/**
 * Викликається один раз на старті ДО першого рендеру.
 * Якщо словник не завантажився, гра все одно піднімається — просто
 * покаже ключі; це помітно, але краще за білий екран.
 */
export async function initI18n() {
  try {
    const res = await fetch('/api/languages', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.languages) && data.languages.length) available = data.languages;
    }
  } catch {
    /* лишаємо запасний список */
  }

  current = detectLanguage(available);

  let bundle = {};
  try {
    bundle = await fetchBundle(current);
  } catch (err) {
    console.error('[i18n]', err.message);
  }

  await i18next.init({
    lng: current,
    fallbackLng: DEFAULT_LANG,
    resources: { [current]: { translation: bundle } },
    interpolation: { escapeValue: false }, // екранує вже шар відображення
    returnEmptyString: false,
  });

  ready = true;
  document.documentElement.lang = current;
  applyStatic();
  return current;
}

/** Перемикає мову: вантажить словник, оновлює розмітку, будить підписників. */
export async function setLanguage(lng) {
  if (!available.some((l) => l.code === lng) || lng === current) return current;

  let bundle;
  try {
    bundle = await fetchBundle(lng);
  } catch (err) {
    console.error('[i18n]', err.message);
    return current;
  }

  i18next.addResourceBundle(lng, 'translation', bundle, true, true);
  await i18next.changeLanguage(lng);
  current = lng;

  localStorage.setItem(STORAGE_KEY, lng);
  document.documentElement.lang = lng;
  // Сервер має знати вибір, щоб його повідомлення й перший рендер
  // приходили тією ж мовою.
  fetch('/api/lang', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ lang: lng }),
  }).catch(() => { /* не критично: локальний вибір уже застосовано */ });

  applyStatic();
  listeners.forEach((fn) => {
    try {
      fn(lng);
    } catch (err) {
      console.error('[i18n] слухач', err);
    }
  });
  return lng;
}

// ══════════════════════════════════════════════════════════════
// СТАТИЧНА РОЗМІТКА
// ══════════════════════════════════════════════════════════════

/**
 * Перекладає розмітку за data-атрибутами. Так HTML лишається читабельним
 * і не перетворюється на купу порожніх елементів, які наповнює JS.
 *
 *   data-i18n="hub.dailyName"           -> textContent
 *   data-i18n-html="rating.howItWorks"  -> innerHTML (для тексту з <b>)
 *   data-i18n-placeholder="..."         -> placeholder
 *   data-i18n-title="..."               -> title
 */
export function applyStatic(root = document) {
  if (!ready) return;
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  root.querySelectorAll('[data-i18n-html]').forEach((el) => {
    el.innerHTML = t(el.getAttribute('data-i18n-html'));
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
  });
}

// ══════════════════════════════════════════════════════════════
// ФОРМАТУВАННЯ
// Дати й числа мають слухатись мови так само, як текст.
// ══════════════════════════════════════════════════════════════
export function fmtNumber(value) {
  try {
    return new Intl.NumberFormat(current).format(value);
  } catch {
    return String(value);
  }
}

export function fmtDate(ms, opts = { dateStyle: 'medium' }) {
  try {
    return new Intl.DateTimeFormat(current, opts).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** «3 дні тому» / «in 3 days» — засобами самої платформи. */
export function fmtRelative(ms) {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const units = [
    ['day', 86400000],
    ['hour', 3600000],
    ['minute', 60000],
    ['second', 1000],
  ];
  try {
    const rtf = new Intl.RelativeTimeFormat(current, { numeric: 'auto' });
    for (const [unit, size] of units) {
      if (abs >= size || unit === 'second') {
        return rtf.format(Math.round(diff / size), unit);
      }
    }
  } catch {
    /* нижче запасний варіант */
  }
  return fmtDate(ms);
}
