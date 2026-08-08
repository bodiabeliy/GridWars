'use strict';
/**
 * Тести адмін-панелі та PWA проти живого сервера.
 *
 * Запуск:
 *   PLOSHA_TRUST_PROXY=1 PLOSHA_REGISTER_LIMIT=300 PORT=3111 npm start
 *   node test/admin.js
 *
 * Окремий PLOSHA_ADMIN_EMAILS більше не потрібен: початкового адміна
 * (admin@gmail.com / логін admin / пароль admin) сервер створює сам.
 */

const PORT = process.env.PORT || 3111;
const BASE = `http://localhost:${PORT}`;
// Початкового адміна створює сервер на старті, тож тести заходять саме
// ним. Перевизначати треба лише тоді, коли сервер запущено з іншими
// PLOSHA_ADMIN_* — тоді підстав ті самі значення сюди.
const ADMIN_EMAIL = process.env.PLOSHA_TEST_ADMIN || 'admin@gmail.com';
const ADMIN_LOGIN = process.env.PLOSHA_TEST_ADMIN_LOGIN || 'admin';
const ADMIN_PASSWORD = process.env.PLOSHA_TEST_ADMIN_PASSWORD || 'admin';

let pass = 0;
let fail = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}
function section(t) {
  console.log(`\n\x1b[1m${t}\x1b[0m`);
}

const RUN = Date.now().toString(36);
let ipCounter = 0;

function client(ip = `10.9.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`) {
  const jar = new Map();
  return {
    jar,
    async req(method, path, body) {
      const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip };
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(BASE + path, {
        method, headers, body: body ? JSON.stringify(body) : undefined,
      });
      for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = raw.split(';');
        const eq = pair.indexOf('=');
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v || /Max-Age=0/i.test(raw)) jar.delete(k);
        else jar.set(k, v);
      }
      let json = null;
      try { json = await res.json(); } catch { /* не JSON */ }
      return { status: res.status, body: json || {}, res };
    },
    get(p) { return this.req('GET', p); },
    post(p, b) { return this.req('POST', p, b); },
  };
}

/** Проста маска-квадрат заданої площі — щоб керувати кількістю клітинок. */
function squareMask(size, filledSide) {
  const mask = new Array(size * size).fill(0);
  const off = Math.floor((size - filledSide) / 2);
  for (let y = 0; y < filledSide; y++) {
    for (let x = 0; x < filledSide; x++) {
      mask[(off + y) * size + (off + x)] = 1;
    }
  }
  return mask;
}

(async () => {
  section('Доступ до адмінки');

  const anon = client();
  const who = await anon.get('/api/admin/whoami');
  ok('whoami доступний усім', who.body.ok);
  ok('адмінку налаштовано', who.body.configured === true,
    who.body.configured ? '' : 'список адміністраторів порожній');
  if (!who.body.configured) {
    console.log('\n⚠️  Список адміністраторів порожній.');
    console.log('   Початковий адмін увімкнений за замовчуванням — схоже,');
    console.log('   сервер запущено з PLOSHA_ADMIN_EMAIL="" (вимкнено навмисно).');
    process.exit(1);
  }
  ok('гість не адмін', who.body.isAdmin === false);

  const denied = await anon.get('/api/admin/metrics');
  ok('гостю метрики закриті', denied.status === 403, denied.body.error);

  // Звичайний акаунт — теж не адмін.
  const mortal = client();
  await mortal.post('/api/auth/register', {
    email: `mortal.${RUN}@example.com`, password: 'Zahyst7Kvitka',
  });
  const mortalTry = await mortal.get('/api/admin/metrics');
  ok('звичайний акаунт не має доступу', mortalTry.status === 403, mortalTry.body.error);
  ok('повертається код forbidden', mortalTry.body.code === 'forbidden');

  // Адресу адміна зайняти реєстрацією НЕ можна — саме це замінило собою
  // підтвердження пошти. Перевіряємо явно: без такої заборони будь-хто,
  // хто вгадає адресу адміна, зареєструвався б на неї першим і отримав
  // адмінку (див. SECURITY_CHECKLIST.md §6).
  const squatter = client();
  const squat = await squatter.post('/api/auth/register', {
    email: ADMIN_EMAIL, password: 'Zahyst7Kvitka', name: 'Самозванець',
  });
  ok('адресу адміна не можна зайняти реєстрацією', squat.body.ok !== true,
    squat.body.ok ? '⛔ РЕЄСТРАЦІЯ ПРОЙШЛА' : squat.body.error || '');

  // Адміністратор. Акаунт створює сам сервер на старті
  // (src/bootstrapAdmin.js), тому тут лише заходимо.
  const boss = client();
  const login = await boss.post('/api/auth/login', {
    email: ADMIN_LOGIN, password: ADMIN_PASSWORD,
  });
  ok('адміністратор увійшов', login.body.ok, login.body.error || '');
  ok('вхід коротким логіном працює', login.body.ok && !ADMIN_LOGIN.includes('@'),
    ADMIN_LOGIN);
  if (!login.body.ok) {
    console.log(`\n⚠️  Не вдалося увійти як «${ADMIN_LOGIN}».`);
    console.log('   Початкового адміна створює сервер на старті. Перевір, що:');
    console.log('     • сервер запущено БЕЗ NODE_ENV=production');
    console.log('       (там дефолтний пароль заборонено навмисно);');
    console.log('     • PLOSHA_ADMIN_EMAIL / PLOSHA_ADMIN_PASSWORD не перевизначено,');
    console.log('       інакше задай PLOSHA_TEST_ADMIN_LOGIN і PLOSHA_TEST_ADMIN_PASSWORD.');
    process.exit(1);
  }

  const bossWho = await boss.get('/api/admin/whoami');
  ok('адміністратор розпізнаний', bossWho.body.isAdmin === true,
    bossWho.body.isAdmin ? '' : `${ADMIN_EMAIL} немає в списку адміністраторів сервера`);
  if (!bossWho.body.isAdmin) {
    console.log(`\n⚠️  Сервер запущено з іншим списком адміністраторів.`);
    console.log(`   Додай ${ADMIN_EMAIL} у PLOSHA_ADMIN_EMAILS (через кому)`);
    console.log(`   або задай PLOSHA_TEST_ADMIN=<пошта-адміна-сервера>.`);
    process.exit(1);
  }

  section('Метрики');
  const m = await boss.get('/api/admin/metrics');
  ok('метрики віддаються', m.body.ok, m.body.error || '');
  const metrics = m.body.metrics || {};
  for (const key of ['users', 'activity', 'daily', 'battle', 'clans', 'leagues', 'season', 'system']) {
    ok(`є розділ ${key}`, !!metrics[key]);
  }
  ok('користувачі пораховані', metrics.users.total >= 2,
    `${metrics.users.total} усього, ${metrics.users.accounts} з акаунтом`);
  ok('гості й акаунти в сумі дають загальну кількість',
    metrics.users.accounts + metrics.users.guests === metrics.users.total);
  ok('історія 14 діб', Array.isArray(metrics.daily.history) && metrics.daily.history.length === 14);
  ok('ліги перелічені', metrics.leagues.length === 8);
  ok('система звітує про памʼять', metrics.system.memoryMb > 0, `${metrics.system.memoryMb} МБ`);
  ok('розмір бази відомий', metrics.system.dbBytes >= 0, `${metrics.system.dbBytes} Б`);

  section('Онлайн');
  const on1 = await boss.get('/api/admin/online');
  ok('лічильник онлайн працює', on1.body.ok && typeof on1.body.online.total === 'number',
    `${on1.body.online.total} онлайн`);
  ok('адмін бачить сам себе як активного', on1.body.online.total >= 1);
  ok('є розклад по джерелах',
    typeof on1.body.online.sockets === 'number' && typeof on1.body.online.httpActive === 'number',
    `сокетів ${on1.body.online.sockets}, http ${on1.body.online.httpActive}`);

  // Новий гість, що робить запит, має зʼявитися в лічильнику.
  const lurker = client();
  await lurker.post('/api/session', { name: 'Спостерігач' });
  const on2 = await boss.get('/api/admin/online');
  ok('новий гість потрапив у лічильник', on2.body.online.total > on1.body.online.total,
    `${on1.body.online.total} → ${on2.body.online.total}`);

  section('Цілі для підміни');
  const targets = await boss.get('/api/admin/custom');
  ok('список цілей віддається', targets.body.ok, targets.body.error || '');
  ok('є 14 найближчих діб', targets.body.upcoming?.length === 14);
  ok('у кожної доби відомий бюджет', targets.body.upcoming.every((d) => d.budget > 0),
    `сьогодні ${targets.body.upcoming[0].budget}`);
  ok('є три події', targets.body.events?.length === 3,
    targets.body.events.map((e) => `${e.periodId}:${e.size}`).join(', '));

  section('Підміна щоденного виклику');
  const day = targets.body.upcoming[3];      // майбутня доба, ще ніхто не грав
  const budget = day.budget;

  // Занадто велика фігура — має бути відхилена як нерозвʼязна.
  const tooBig = await boss.post('/api/admin/custom/daily', {
    dateKey: day.dateKey, size: 16, mask: new Array(256).fill(1), name: 'Усе поле',
  });
  ok('нерозвʼязна фігура відхиляється', tooBig.status === 400 && /бюджет/i.test(tooBig.body.error),
    tooBig.body.error);

  // Порожня — теж.
  const empty = await boss.post('/api/admin/custom/daily', {
    dateKey: day.dateKey, size: 16, mask: new Array(256).fill(0), name: 'Порожньо',
  });
  ok('порожня фігура відхиляється', empty.status === 400, empty.body.error);

  // Некоректний розмір маски.
  const mismatched = await boss.post('/api/admin/custom/daily', {
    dateKey: day.dateKey, size: 16, mask: new Array(100).fill(1), name: 'Крива',
  });
  ok('невідповідність маски й розміру відхиляється', mismatched.status === 400, mismatched.body.error);

  // Минула доба.
  const past = await boss.post('/api/admin/custom/daily', {
    dateKey: '2020-01-01', size: 16, mask: squareMask(16, 8), name: 'Минуле',
  });
  ok('минула доба відхиляється', past.status === 400, past.body.error);

  // Валідна фігура: квадрат зі стороною, що вміщається в бюджет.
  let side = 10;
  while (side * side > budget * 0.8 && side > 4) side--;
  const good = await boss.post('/api/admin/custom/daily', {
    dateKey: day.dateKey, size: 16, mask: squareMask(16, side), name: 'Квадрат із фото',
    sourceName: 'photo.jpg',
  });
  ok('валідна фігура публікується', good.body.ok, good.body.error || `${side}×${side}`);
  ok('повертається бюджет доби', good.body.budget === budget, `${good.body.budget}`);

  // Головна перевірка: гра справді віддає підмінену фігуру.
  const puzzle = await anon.get(`/api/daily?date=${day.dateKey}`);
  ok('гра віддає підмінену фігуру',
    puzzle.body.puzzle?.artName === 'Квадрат із фото', puzzle.body.puzzle?.artName);
  ok('позначка isCustom стоїть', puzzle.body.puzzle?.isCustom === true);
  ok('ціль відповідає масці', puzzle.body.puzzle?.targetCells === side * side,
    `${puzzle.body.puzzle?.targetCells} = ${side}×${side}`);
  ok('кидки лишились детермінованими від дати',
    puzzle.body.puzzle?.budget === budget, `бюджет ${puzzle.body.puzzle?.budget}`);
  const zonesInside = puzzle.body.puzzle.zones.every(
    (z, i) => z === 0 || puzzle.body.puzzle.mask[i] === 1);
  ok('бонусні зони перегенеровані під нову фігуру', zonesInside);

  // Зняття підміни повертає згенеровану фігуру.
  const cleared = await boss.post('/api/admin/custom/daily/clear', { dateKey: day.dateKey });
  ok('підміну знято', cleared.body.ok);
  const back = await anon.get(`/api/daily?date=${day.dateKey}`);
  ok('гра повернулась до згенерованої фігури',
    back.body.puzzle?.artName !== 'Квадрат із фото' && !back.body.puzzle?.isCustom,
    back.body.puzzle?.artName);

  section('Підміна картинки Pixel Art Battle');
  const ev = targets.body.events.find((e) => !e.started) || targets.body.events[0];
  const pxCount = ev.size * ev.size;
  const palette = ['#e94560', '#00c2a8', '#ffd700'];
  const pixels = new Array(pxCount).fill(-1);
  for (let i = 0; i < pxCount; i++) if (i % 3 === 0) pixels[i] = i % palette.length;

  const wrongSize = await boss.post('/api/admin/custom/battle', {
    eventId: ev.id, size: ev.size + 8, pixels: new Array((ev.size + 8) ** 2).fill(0), palette,
  });
  ok('невірний розмір полотна відхиляється', wrongSize.status === 400, wrongSize.body.error);

  const badPalette = await boss.post('/api/admin/custom/battle', {
    eventId: ev.id, size: ev.size, pixels, palette: ['червоний'],
  });
  ok('некоректна палітра відхиляється', badPalette.status === 400, badPalette.body.error);

  const okBattle = await boss.post('/api/admin/custom/battle', {
    eventId: ev.id, size: ev.size, pixels, palette, name: 'Картинка з фото', sourceName: 'pic.png',
  });
  ok('картинка публікується', okBattle.body.ok, okBattle.body.error || '');

  const battleView = await boss.get(`/api/battle?period=${ev.periodId}`);
  ok('гра віддає підмінену картинку',
    battleView.body.event?.target?.name === 'Картинка з фото',
    battleView.body.event?.target?.name);
  ok('позначка isCustom стоїть', battleView.body.event?.target?.isCustom === true);
  ok('палітра збереглася',
    JSON.stringify(battleView.body.event.target.palette) === JSON.stringify(palette));

  const clearedBattle = await boss.post('/api/admin/custom/battle/clear', { eventId: ev.id });
  ok('картинку знято', clearedBattle.body.ok);
  const battleBack = await boss.get(`/api/battle?period=${ev.periodId}`);
  ok('гра повернулась до згенерованої картинки',
    battleBack.body.event?.target?.name !== 'Картинка з фото',
    battleBack.body.event?.target?.name);

  section('PWA');
  const manifestRes = await fetch(`${BASE}/manifest.webmanifest`);
  ok('маніфест віддається', manifestRes.status === 200);
  const manifest = await manifestRes.json();
  ok('маніфест має назву й старт', !!manifest.name && !!manifest.start_url,
    `${manifest.name} · ${manifest.start_url}`);
  ok('display standalone', manifest.display === 'standalone');
  ok('є іконки 192 і 512',
    manifest.icons.some((i) => i.sizes === '192x192') && manifest.icons.some((i) => i.sizes === '512x512'));
  ok('є maskable-іконка', manifest.icons.some((i) => i.purpose === 'maskable'));
  ok('є ярлики', manifest.shortcuts?.length >= 2, `${manifest.shortcuts?.length} ярликів`);

  const swRes = await fetch(`${BASE}/sw.js`);
  const swText = await swRes.text();
  ok('service worker віддається', swRes.status === 200);
  ok('заголовок Service-Worker-Allowed', swRes.headers.get('service-worker-allowed') === '/');
  ok('sw не кешується', /no-cache/.test(swRes.headers.get('cache-control') || ''));
  // Назва кеша будується з константи, тож у файлі лишається
  // `plosha-shell-${VERSION}` — перевіряти треба саме константу.
  const swVersion = (swText.match(/const VERSION = '([^']+)'/) || [])[1] || '';
  ok('версію підставлено',
    !swText.includes('__BUILD_VERSION__') && /^\d+\.\d+\.\d+-[0-9a-f]{10}$/.test(swVersion),
    swVersion);
  ok('API виключено з кешу', /pathname\.startsWith\('\/api\/'\)/.test(swText));

  // Хеш має змінюватися разом із кодом — інакше оновлення не доїде.
  const sw2 = await (await fetch(`${BASE}/sw.js`)).text();
  ok('версія стабільна між запитами',
    swVersion === (sw2.match(/const VERSION = '([^']+)'/) || [])[1]);

  for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-192.png',
    '/icons/apple-touch-icon.png', '/favicon.ico', '/icons/og-image.png']) {
    const r = await fetch(BASE + icon);
    ok(`іконка ${icon}`, r.status === 200 && Number(r.headers.get('content-length')) > 500,
      `${Math.round(Number(r.headers.get('content-length')) / 1024)} КБ`);
  }

  const offline = await fetch(`${BASE}/offline.html`);
  ok('офлайн-сторінка є', offline.status === 200);
  const adminPage = await fetch(`${BASE}/admin.html`);
  ok('сторінка адмінки віддається', adminPage.status === 200);

  console.log(`\n${'─'.repeat(56)}`);
  console.log(`\x1b[1mПідсумок адмінки й PWA:\x1b[0m ${pass} пройдено, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('\n❌', err);
  process.exit(1);
});
