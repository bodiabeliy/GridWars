/* eslint-env serviceworker */
/**
 * SERVICE WORKER.
 *
 * Дає грі три речі: встановлення на телефон, миттєвий старт із кешу
 * й зрозумілу поведінку без мережі.
 *
 * ── ЩО КЕШУЄТЬСЯ, А ЩО НІ ────────────────────────────────────────
 * Оболонка (HTML, CSS, модулі, іконки, словники) — cache-first: вона
 * змінюється лише з релізом, і саме вона дає миттєвий запуск.
 *
 * Усе під /api/ — ТІЛЬКИ мережа. Це принципово: головоломка залежить
 * від доби, полотно клану змінюється щосекунди, таблиці — живі. Кеш
 * тут показував би вчорашню гру як сьогоднішню, і гравець надсилав би
 * рішення не тієї задачі.
 *
 * ── ОНОВЛЕННЯ ────────────────────────────────────────────────────
 * Версію кешу підставляє сервер: він рахує хеш від вмісту файлів
 * оболонки. Будь-яка зміна коду → новий хеш → новий кеш → старий
 * видаляється. Нічого не треба бампати вручну.
 */

const VERSION = '__BUILD_VERSION__';
const SHELL_CACHE = `plosha-shell-${VERSION}`;
const RUNTIME_CACHE = `plosha-runtime-${VERSION}`;

/** Оболонка: без цього гра не запуститься. */
const SHELL = [
  '/',
  '/index.html',
  '/offline.html',
  '/css/styles.css',
  '/js/main.js',
  '/js/core.js',
  '/js/i18n.js',
  '/js/auth.js',
  '/js/rating.js',
  '/js/daily.js',
  '/js/battle.js',
  '/js/clans.js',
  '/js/pvp.js',
  // Без цього модуля pvp.js не імпортується — тобто саме без мережі,
  // коли гра з ботом і потрібна найбільше, застосунок не запустився б.
  '/js/offlineQueue.js',
  '/js/videoExport.js',
  '/js/pwa.js',
  '/vendor/i18next.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
];

/**
 * Словники кешуємо окремо: вони потрібні для першого кадру, але їх
 * шлях під /api/, тобто під загальним правилом «тільки мережа».
 * Виняток свідомий і вузький.
 */
const LOCALE_RE = /^\/api\/locales\//;
const LANGUAGES_RE = /^\/api\/languages$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      // addAll падає цілком, якщо хоч один файл недоступний, тому
      // кладемо поштучно: краще неповний кеш, ніж жодного.
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('plosha-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

/** Клієнт може попросити застосувати оновлення негайно. */
self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) {
    // Оновлюємо у фоні: наступний запуск отримає свіжий файл,
    // а поточний не чекає на мережу.
    fetchAndPut(request, cacheName).catch(() => {});
    return cached;
  }
  return fetchAndPut(request, cacheName);
}

async function fetchAndPut(request, cacheName) {
  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    const cache = await caches.open(cacheName);
    cache.put(request, response.clone());
  }
  return response;
}

/** Мережа з відкатом у кеш — для словників: свіжі, але переживають офлайн. */
async function networkFirst(request, cacheName) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Адмінка навмисно поза кешем: там живі метрики, застарілі цифри
  // гірші за їх відсутність.
  if (url.pathname.startsWith('/admin')) return;

  if (LOCALE_RE.test(url.pathname) || LANGUAGES_RE.test(url.pathname)) {
    event.respondWith(networkFirst(request, RUNTIME_CACHE));
    return;
  }

  // Ігрові дані ніколи не беруться з кешу.
  if (url.pathname.startsWith('/api/')) return;

  // Навігація: спершу мережа (щоб побачити свіжий index.html),
  // при відмові — кеш, і лише потім сторінка «немає зв'язку».
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          caches.open(SHELL_CACHE).then((c) => c.put('/index.html', res.clone()));
          return res;
        })
        .catch(async () =>
          (await caches.match(request))
          || (await caches.match('/index.html'))
          || caches.match('/offline.html'))
    );
    return;
  }

  event.respondWith(
    cacheFirst(request, SHELL_CACHE).catch(async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      return new Response('', { status: 504, statusText: 'Offline' });
    })
  );
});
