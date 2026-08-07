'use strict';
/**
 * Площа — сервер.
 *
 * Три режими:
 *   PvP               — кімнати в пам'яті, обмін через WebSocket (як було)
 *   Щоденний виклик   — REST, детермінована головоломка, серверна перевірка
 *   Pixel Art Battle  — REST + WebSocket-трансляція спільного полотна клану
 *
 * Розділення транспорту свідоме: PvP — покрокова гра зі станом сесії,
 * тому WS. Щоденний виклик — запит/відповідь, тому REST. Battle —
 * REST для дій і WS лише для трансляції чужих мазків.
 */

const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const http = require('http');
const path = require('path');

const store = require('./src/store');
const auth = require('./src/auth');
const profiles = require('./src/profiles');
const clans = require('./src/clans');
const rating = require('./src/rating');
const rankings = require('./src/rankings');
const daily = require('./src/daily');
const battle = require('./src/pixelBattle');
const rooms = require('./src/rooms');
const i18n = require('./src/i18n');
const admin = require('./src/admin');
const crypto = require('crypto');
const { utcDayKey } = require('./src/rng');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.json({ limit: '256kb' }));
/**
 * Service worker із підставленою версією кешу.
 *
 * Версія — хеш від вмісту файлів оболонки. Будь-яка зміна коду дає новий
 * хеш, браузер бачить інший sw.js, ставить його й викидає старий кеш.
 * Інакше довелося б памʼятати про ручний бамп версії при кожному релізі —
 * а забутий бамп означає, що гравці місяцями сидять на старій збірці.
 */
const SW_PATH = path.join(__dirname, 'public', 'sw.js');
let swCache = null;

function buildServiceWorker() {
  const fs = require('fs');
  const src = fs.readFileSync(SW_PATH, 'utf8');
  const hash = crypto.createHash('sha1');
  hash.update(require('./package.json').version);
  for (const rel of [
    'public/index.html', 'public/css/styles.css', 'public/sw.js',
    'public/manifest.webmanifest',
    ...fs.readdirSync(path.join(__dirname, 'public', 'js')).map((f) => `public/js/${f}`),
  ]) {
    try {
      hash.update(fs.readFileSync(path.join(__dirname, rel)));
    } catch { /* файл міг зникнути — просто не враховуємо */ }
  }
  const version = `${require('./package.json').version}-${hash.digest('hex').slice(0, 10)}`;
  return { body: src.replace('__BUILD_VERSION__', version), version };
}

app.get('/sw.js', guard((req, res) => {
  // У розробці перечитуємо щоразу, у продакшені кешуємо в памʼяті.
  if (!swCache || process.env.NODE_ENV !== 'production') swCache = buildServiceWorker();
  res.type('application/javascript');
  res.set('Cache-Control', 'no-cache'); // сам SW ніколи не кешуємо
  res.set('Service-Worker-Allowed', '/');
  res.send(swCache.body);
}));

// Статика — ПІСЛЯ /sw.js: інакше express.static віддав би файл як є,
// з невідпрацьованим плейсхолдером версії, і кеш ніколи б не оновлювався.
app.use(express.static(path.join(__dirname, 'public')));

// i18next віддаємо зі своїх node_modules, а не з CDN: гра має підніматися
// в закритому контурі й не залежати від чужої доступності.
app.get('/vendor/i18next.js', (req, res) => {
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'node_modules', 'i18next', 'dist', 'esm', 'i18next.js'));
});


// X-Forwarded-For можна підробити, тому довіряємо йому лише коли явно
// сказано, що перед нами стоїть проксі. Інакше обмеження реєстрацій
// "на IP" обходилося б одним підробленим заголовком.
// За балансувальником: PLOSHA_TRUST_PROXY=1 (або число хопів).
const TRUST_PROXY = process.env.PLOSHA_TRUST_PROXY;
if (TRUST_PROXY) {
  app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);
}

store.load();
i18n.init();

// Присутність для запитів, які не проходять через authed() —
// наприклад читання словників. Основний облік іде в самому authed(),
// бо лише там особистість гостя остаточно відома.
app.use('/api', (req, res, next) => {
  try {
    const token = auth.parseCookies(req.get('cookie'))[auth.COOKIE_NAME];
    const resolved = token ? auth.resolveSession(token) : null;
    const guest = !resolved ? profiles.findByToken(req.get('X-Player-Token')) : null;
    admin.noteHttp(resolved?.profile?.id || guest?.id || null);
  } catch { /* облік присутності не має ламати запит */ }
  next();
});

// ═══════════════════════════════════════════════════════════════
// ДОПОМІЖНЕ
// ═══════════════════════════════════════════════════════════════

/**
 * Визначає, хто робить запит. Два шляхи, у порядку пріоритету:
 *
 *  1. Сесійна httpOnly-кука — справжній акаунт;
 *  2. Гостьовий токен у заголовку X-Player-Token — грати можна без реєстрації.
 *
 * Якщо немає нічого, створюється гостьовий профіль: бар'єру входу немає,
 * але рейтингові дії для гостя закриті (див. requireAccount).
 *
 * ВАЖЛИВО: ім'я береться ВИКЛЮЧНО із заголовка X-Player-Name, ніколи з тіла.
 * У тілі поле `name` означає зовсім інше залежно від ендпоінта — наприклад
 * назву клану в POST /api/clans. Якщо читати його як ім'я гравця, створення
 * клану "Тестклан" мовчки перейменовує самого гравця на "Тестклан".
 */
function authed(req) {
  const sessionToken = sessionTokenOf(req);
  if (sessionToken) {
    const resolved = auth.resolveSession(sessionToken);
    if (resolved) {
      req._session = resolved;
      admin.noteHttp(resolved.profile.id);
      return resolved.profile;
    }
  }
  const guestToken = req.get('X-Player-Token') || req.query?.token;
  const profile = profiles.resolveByToken(guestToken, headerName(req));
  // Позначку ставимо саме тут: у middleware особистість ще невідома —
  // гість без токена отримує профіль лише всередині цього виклику,
  // і без цього перший візит не потрапляв би в лічильник онлайн.
  admin.noteHttp(profile.id);
  return profile;
}

function sessionTokenOf(req) {
  const cookies = auth.parseCookies(req.get('cookie'));
  return cookies[auth.COOKIE_NAME] || null;
}

function headerName(req) {
  const raw = req.get('X-Player-Name');
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // погано закодований заголовок не має ламати запит
  }
}

/**
 * req.ip уже враховує налаштування trust proxy: без нього повертається
 * реальна адреса сокета, з ним — перший довірений X-Forwarded-For.
 * Саме тому тут немає ручного розбору заголовка.
 */
function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || null;
}

function isSecureRequest(req) {
  return req.secure || req.get('x-forwarded-proto') === 'https';
}

function setSessionCookie(req, res, token) {
  res.setHeader(
    'Set-Cookie',
    auth.serializeCookie(auth.COOKIE_NAME, token, {
      maxAgeMs: auth.SESSION_TTL_MS,
      secure: isSecureRequest(req),
    })
  );
}

function clearSessionCookie(req, res) {
  res.setHeader(
    'Set-Cookie',
    auth.serializeCookie(auth.COOKIE_NAME, '', { clear: true, secure: isSecureRequest(req) })
  );
}

/**
 * Ворота адмінки. Список адміністраторів — у змінній оточення, а не в
 * базі: інакше доступ до бази означав би можливість підвищити себе.
 */
function requireAdmin(req, res) {
  const profile = authed(req);
  if (!admin.adminConfigured()) {
    res.status(503).json({
      ok: false,
      code: 'admin_not_configured',
      error: 'Адмінку не налаштовано: задай PLOSHA_ADMIN_EMAILS',
    });
    return null;
  }
  if (!admin.isAdmin(profile)) {
    res.status(403).json({ ok: false, code: 'forbidden', error: 'Доступ лише для адміністраторів' });
    return null;
  }
  return profile;
}

/**
 * Ворота для всього, що впливає на рейтинг. Повертає профіль або null,
 * уже надіславши відповідь 401 із машинозчитуваним кодом, щоб клієнт
 * міг показати вікно входу замість голої помилки.
 */
function requireAccount(req, res) {
  const profile = authed(req);
  const verdict = auth.canRank(profile);
  if (!verdict.ok) {
    // Повідомлення — мовою запиту: клієнт показує його як є.
    const lng = i18n.resolveLanguage(req, profile);
    const key = verdict.code === 'email_unverified' ? 'server.emailUnverified' : 'server.accountRequired';
    res.status(401).json({ ok: false, error: i18n.t(key, lng), code: verdict.code });
    return null;
  }
  return profile;
}

function ok(res, payload) {
  res.json({ ok: true, ...payload });
}

/**
 * @param {object} extra додаткові поля відповіді (наприклад waitMs для
 *   кулдауну) — клієнту потрібні деталі помилки, а не лише її текст.
 */
function fail(res, message, code = 400, extra = null) {
  res.status(code).json({ ok: false, error: message, ...(extra || {}) });
}

/**
 * Обгортка, щоб виняток у хендлері не валив процес.
 * Обробляє і синхронні, і async-хендлери: хешування пароля асинхронне,
 * і без catch на промісі відмова спливала б як unhandledRejection.
 */
function guard(handler) {
  return (req, res) => {
    const onError = (err) => {
      console.error('[api]', req.method, req.path, err);
      if (!res.headersSent) fail(res, i18n.t('server.internalError', i18n.resolveLanguage(req, null)), 500);
    };
    try {
      const out = handler(req, res);
      if (out && typeof out.catch === 'function') out.catch(onError);
    } catch (err) {
      onError(err);
    }
  };
}

// ═══════════════════════════════════════════════════════════════
// ПРОФІЛЬ
// ═══════════════════════════════════════════════════════════════
// Єдиний ендпоінт, де ім'я легітимно приходить у тілі — це його контракт.
// Спершу пробуємо сесію: якщо гравець уже увійшов, гостьовий профіль
// створювати не треба.
app.post('/api/session', guard((req, res) => {
  const sessionToken = sessionTokenOf(req);
  if (sessionToken) {
    const resolved = auth.resolveSession(sessionToken);
    if (resolved) {
      return ok(res, {
        token: null,
        profile: profiles.publicProfile(resolved.profile),
        account: auth.publicAccount(resolved.account),
      });
    }
  }
  const token = req.get('X-Player-Token') || req.body?.token;
  const profile = profiles.resolveByToken(token, req.body?.name || headerName(req));
  // Цей маршрут не викликає authed(), а саме він — перший запит нового
  // відвідувача. Без цієї позначки новачок не потрапляв би в онлайн.
  admin.noteHttp(profile.id);
  ok(res, {
    token: profile.token, // гостьовий токен; для акаунтів завжди null
    profile: profiles.publicProfile(profile),
    account: null,
  });
}));

// ═══════════════════════════════════════════════════════════════
// МОВИ
// ═══════════════════════════════════════════════════════════════
app.get('/api/languages', guard((req, res) => {
  ok(res, { languages: i18n.languages(), current: i18n.resolveLanguage(req, null) });
}));

/** Словник цілком — клієнт вантажить його одним запитом на старті. */
app.get('/api/locales/:lng', guard((req, res) => {
  const lng = req.params.lng;
  if (!i18n.isSupported(lng)) return fail(res, i18n.t('server.notFound', lng), 404);
  // Словники змінюються лише з релізом, тож кешування безпечне
  // і прибирає зайвий запит на кожному завантаженні сторінки.
  res.set('Cache-Control', 'public, max-age=300');
  ok(res, { lang: i18n.normalize(lng), bundle: i18n.bundle(lng) });
}));

/**
 * Явний вибір мови. Зберігаємо і в куці (для першого рендеру), і в
 * профілі — щоб вибір переїжджав разом з акаунтом на інші пристрої.
 */
app.post('/api/lang', guard((req, res) => {
  const lang = i18n.normalize(req.body?.lang);
  if (!lang) return fail(res, i18n.t('server.notFound', i18n.DEFAULT_LANG), 400);
  const profile = authed(req);
  if (profile) {
    profile.lang = lang;
    store.save();
  }
  res.setHeader('Set-Cookie', i18n.langCookie(lang, { secure: isSecureRequest(req) }));
  ok(res, { lang });
}));

// ═══════════════════════════════════════════════════════════════
// АКАУНТИ
// ═══════════════════════════════════════════════════════════════

/**
 * Реєстрація. Якщо запит приходить від гостя, його профіль привласнюється
 * акаунту — рейтинг, стрік і клан не губляться.
 */
app.post('/api/auth/register', guard(async (req, res) => {
  const { email, password, name } = req.body || {};
  const guest = authed(req);
  const result = await auth.register({
    email,
    password,
    name: name || guest?.name,
    guestProfileId: guest && !guest.accountId ? guest.id : null,
    ip: clientIp(req),
    ua: req.get('user-agent'),
  });
  if (result.error) {
    return fail(res, result.error, result.retryAfterMs ? 429 : 400,
      result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : null);
  }
  setSessionCookie(req, res, result.token);
  ok(res, {
    profile: profiles.publicProfile(result.profile),
    account: auth.publicAccount(result.account),
    claimed: result.claimed, // чи перенесено прогрес гостя
  });
}));

app.post('/api/auth/login', guard(async (req, res) => {
  const { email, password } = req.body || {};
  const result = await auth.login({
    email,
    password,
    ip: clientIp(req),
    ua: req.get('user-agent'),
  });
  if (result.error) {
    return fail(res, result.error, result.retryAfterMs ? 429 : 401,
      result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : null);
  }
  setSessionCookie(req, res, result.token);
  ok(res, {
    profile: profiles.publicProfile(result.profile),
    account: auth.publicAccount(result.account),
  });
}));

app.post('/api/auth/logout', guard((req, res) => {
  auth.destroySession(sessionTokenOf(req));
  clearSessionCookie(req, res);
  ok(res, { loggedOut: true });
}));

app.post('/api/auth/password', guard(async (req, res) => {
  const token = sessionTokenOf(req);
  const resolved = token ? auth.resolveSession(token) : null;
  if (!resolved) return fail(res, 'Потрібен вхід', 401, { code: 'account_required' });

  const result = await auth.changePassword({
    accountId: resolved.account.id,
    currentPassword: req.body?.currentPassword,
    newPassword: req.body?.newPassword,
    keepToken: token,
  });
  if (result.error) return fail(res, result.error);
  ok(res, { changed: true, closedSessions: result.closedSessions });
}));

app.get('/api/auth/sessions', guard((req, res) => {
  const token = sessionTokenOf(req);
  const resolved = token ? auth.resolveSession(token) : null;
  if (!resolved) return fail(res, 'Потрібен вхід', 401, { code: 'account_required' });
  ok(res, { sessions: auth.listSessions(resolved.account.id, token) });
}));

app.post('/api/auth/sessions/revoke', guard((req, res) => {
  const token = sessionTokenOf(req);
  const resolved = token ? auth.resolveSession(token) : null;
  if (!resolved) return fail(res, 'Потрібен вхід', 401, { code: 'account_required' });
  const closed = auth.destroyAllSessions(resolved.account.id, { exceptToken: token });
  ok(res, { closed });
}));

// Готовий ендпоінт підтвердження пошти. Листи поки не надсилаються —
// потрібен провайдер розсилки; див. README.
app.get('/api/auth/verify', guard((req, res) => {
  const result = auth.verifyEmail(req.query?.token);
  if (result.error) return fail(res, result.error);
  ok(res, { verified: true, email: result.email });
}));

app.get('/api/me', guard((req, res) => {
  const profile = authed(req);
  ok(res, { profile: profiles.publicProfile(profile) });
}));

app.post('/api/me/name', guard((req, res) => {
  const profile = authed(req);
  const updated = profiles.rename(profile.id, req.body?.name);
  ok(res, { profile: profiles.publicProfile(updated) });
}));

// ═══════════════════════════════════════════════════════════════
// ЩОДЕННИЙ ВИКЛИК
// ═══════════════════════════════════════════════════════════════
app.get('/api/daily', guard((req, res) => {
  const profile = authed(req);
  const dateKey = req.query.date || utcDayKey();
  const puzzle = daily.publicPuzzle(dateKey);
  const board = daily.leaderboard(dateKey, { limit: 100, around: profile.id });
  ok(res, {
    puzzle,
    leaderboard: board,
    // Скільки RP дасть поточне місце, якщо доба закриється просто зараз.
    provisionalRp: rankings.provisionalRp(dateKey, profile.id),
    rating: rankings.ratingSummary(profile.id),
    profile: profiles.publicProfile(profile),
  });
}));

// Рейтингова дія: саме тут накручувався рахунок із режиму інкогніто.
app.post('/api/daily/submit', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const { dateKey, moves } = req.body || {};
  const key = dateKey || utcDayKey();
  const result = daily.submit(profile.id, key, moves);
  if (result.error) return fail(res, result.error);
  ok(res, {
    ...result,
    provisionalRp: rankings.provisionalRp(key, profile.id),
    profile: profiles.publicProfile(profiles.getById(profile.id)),
  });
}));

app.get('/api/daily/leaderboard', guard((req, res) => {
  const profile = authed(req);
  const dateKey = req.query.date || utcDayKey();
  ok(res, { leaderboard: daily.leaderboard(dateKey, { limit: 100, around: profile.id }) });
}));

app.get('/api/daily/solution/:profileId', guard((req, res) => {
  const dateKey = req.query.date || utcDayKey();
  const solution = daily.getSolution(dateKey, req.params.profileId);
  if (!solution) return fail(res, 'Рішення не знайдено', 404);
  ok(res, { solution });
}));

// ═══════════════════════════════════════════════════════════════
// РЕЙТИНГ, ЛІГИ, СВІТОВІ ТАБЛИЦІ
// ═══════════════════════════════════════════════════════════════

app.get('/api/rating', guard((req, res) => {
  const profile = authed(req);
  rankings.ensureRatingFields(profile);
  ok(res, {
    rating: rankings.ratingSummary(profile.id),
    leagues: rankings.leagueDistribution(),
    countries: rankings.COUNTRIES.map(([code, flag]) => ({ code, flag })),
    profile: profiles.publicProfile(profile),
  });
}));

/**
 * Світова таблиця. scope: world | country | friends.
 * Перед видачею добиваємо непідбиті доби, щоб таблиця не «відставала»
 * від реальності після простою сервера.
 */
app.get('/api/rating/leaderboard', guard((req, res) => {
  const profile = authed(req);
  rankings.closePendingDays();
  const scope = ['world', 'country', 'friends'].includes(req.query.scope) ? req.query.scope : 'world';
  ok(res, {
    leaderboard: rankings.leaderboard({
      scope,
      country: req.query.country || null,
      viewerId: profile.id,
      limit: Math.min(200, Number(req.query.limit) || 100),
    }),
  });
}));

/** Підсумки конкретної доби — знімок із нарахованими очками. */
app.get('/api/rating/day', guard((req, res) => {
  const dateKey = req.query.date || utcDayKey();
  rankings.closePendingDays();
  const db = store.get();
  const result = db.dailyResults[dateKey];
  if (!result) return fail(res, 'Підсумки цієї доби ще не підбито', 404, { pending: true });
  ok(res, { day: { ...result, table: result.table.slice(0, Math.min(200, Number(req.query.limit) || 100)) } });
}));

app.post('/api/rating/country', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = rankings.setCountry(profile.id, req.body?.country ?? null);
  if (result.error) return fail(res, result.error);
  ok(res, { country: result.country, profile: profiles.publicProfile(profile) });
}));

/** Позначку про підвищення показуємо один раз. */
app.post('/api/rating/promotion/ack', guard((req, res) => {
  const profile = authed(req);
  ok(res, { promotion: rankings.acknowledgePromotion(profile.id) });
}));

app.get('/api/friends', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  rankings.ensureRatingFields(profile);
  ok(res, { friends: rankings.listFriends(profile.id), friendCode: profile.friendCode });
}));

app.post('/api/friends', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = rankings.addFriend(profile.id, req.body?.code);
  if (result.error) return fail(res, result.error);
  ok(res, { friend: result.friend, friends: rankings.listFriends(profile.id) });
}));

app.post('/api/friends/remove', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = rankings.removeFriend(profile.id, req.body?.friendId);
  if (result.error) return fail(res, result.error);
  ok(res, { friends: rankings.listFriends(profile.id) });
}));

// ═══════════════════════════════════════════════════════════════
// КЛАНИ
// ═══════════════════════════════════════════════════════════════
app.get('/api/clans', guard((req, res) => {
  ok(res, { clans: clans.listClans({ limit: 50 }) });
}));

app.get('/api/clans/mine', guard((req, res) => {
  const profile = authed(req);
  const clan = profile.clanId ? clans.getById(profile.clanId) : null;
  ok(res, { clan: clan ? clans.publicClan(clan, { withMembers: true }) : null });
}));

app.post('/api/clans', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = clans.createClan(profile.id, req.body || {});
  if (result.error) return fail(res, result.error);
  ok(res, { clan: clans.publicClan(result.clan, { withMembers: true }) });
}));

app.post('/api/clans/join', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = clans.joinClan(profile.id, req.body?.tag);
  if (result.error) return fail(res, result.error);
  ok(res, { clan: clans.publicClan(result.clan, { withMembers: true }) });
}));

app.post('/api/clans/leave', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = clans.leaveClan(profile.id);
  if (result.error) return fail(res, result.error);
  ok(res, { left: true });
}));

app.post('/api/clans/role', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const result = clans.setRole(profile.id, req.body?.memberId, req.body?.role);
  if (result.error) return fail(res, result.error);
  ok(res, { clan: clans.publicClan(result.clan, { withMembers: true }) });
}));

// ═══════════════════════════════════════════════════════════════
// PIXEL ART BATTLE
// ═══════════════════════════════════════════════════════════════
app.get('/api/battle', guard((req, res) => {
  const profile = authed(req);
  const periodId = req.query.period || 'weekly';
  if (!battle.PERIODS[periodId]) {
    return fail(res, i18n.t('server.unknownPeriod', i18n.resolveLanguage(req, profile)));
  }
  const event = battle.getCurrentEvent(periodId);
  ok(res, {
    event: battle.publicEvent(event.id, profile.id),
    periods: Object.values(battle.PERIODS).map((p) => ({ id: p.id, label: p.label, size: p.size })),
    profile: profiles.publicProfile(profile),
  });
}));

app.post('/api/battle/roll', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const eventId = req.body?.eventId;
  const result = battle.roll(eventId, profile.id);
  if (result.error) {
    return result.waitMs
      ? fail(res, result.error, 429, { waitMs: result.waitMs })
      : fail(res, result.error, 400);
  }
  ok(res, result);
}));

app.post('/api/battle/paint', guard((req, res) => {
  const profile = requireAccount(req, res);
  if (!profile) return;
  const { eventId, r, c, rot, color } = req.body || {};
  const result = battle.paint(eventId, profile.id, { r, c, rot, color });
  if (result.error) return fail(res, result.error);

  // Трансляція мазка решті клану — щоб полотно оживало в реальному часі.
  broadcastToClan(profile.clanId, {
    type: 'battle_paint',
    eventId,
    clanId: profile.clanId,
    by: { id: profile.id, name: profile.name },
    cell: result.cell,
    stats: result.stats,
    completed: result.completed,
  });

  ok(res, result);
}));

app.get('/api/battle/standings', guard((req, res) => {
  const eventId = req.query.eventId;
  ok(res, { standings: battle.standings(eventId) });
}));

app.get('/api/battle/timelapse', guard((req, res) => {
  const profile = authed(req);
  const eventId = req.query.eventId;
  const clanId = req.query.clanId || profile.clanId;
  if (!clanId) return fail(res, 'Клан не вказано');
  const data = battle.timelapse(eventId, clanId);
  if (!data) return fail(res, 'Даних для таймлапсу немає', 404);
  ok(res, { timelapse: data });
}));

app.get('/api/battle/events', guard((req, res) => {
  ok(res, { events: battle.listEvents() });
}));

// ═══════════════════════════════════════════════════════════════
// АДМІН-ПАНЕЛЬ
// ═══════════════════════════════════════════════════════════════

/** Чи бачить поточний гравець адмінку — для кнопки в інтерфейсі. */
app.get('/api/admin/whoami', guard((req, res) => {
  const profile = authed(req);
  ok(res, {
    isAdmin: admin.isAdmin(profile),
    configured: admin.adminConfigured(),
  });
}));

app.get('/api/admin/metrics', guard((req, res) => {
  if (!requireAdmin(req, res)) return;
  ok(res, { metrics: admin.metrics() });
}));

/** Легкий ендпоінт лише для лічильника онлайн — його смикають часто. */
app.get('/api/admin/online', guard((req, res) => {
  if (!requireAdmin(req, res)) return;
  ok(res, { online: admin.onlineNow() });
}));

app.get('/api/admin/custom', guard((req, res) => {
  if (!requireAdmin(req, res)) return;
  const battle = require('./src/pixelBattle');
  ok(res, {
    custom: admin.listCustom(),
    // Клієнту потрібні бюджети найближчих діб, щоб одразу показати,
    // чи вміщається сконвертована фігура.
    upcoming: Array.from({ length: 14 }, (_, i) => {
      const key = new Date(Date.now() + i * 86400000).toISOString().slice(0, 10);
      return { dateKey: key, budget: daily.rollBudgetFor(key), custom: !!admin.getCustomDaily(key) };
    }),
    events: Object.keys(battle.PERIODS).map((pid) => {
      const ev = battle.getCurrentEvent(pid);
      return {
        id: ev.id, periodId: pid, size: ev.size, endsAt: ev.endsAt,
        custom: !!admin.getCustomBattle(ev.id),
        started: Object.values(ev.boards).some((b) => (b.placements || 0) > 0),
      };
    }),
  });
}));

app.post('/api/admin/custom/daily', guard((req, res) => {
  const profile = requireAdmin(req, res);
  if (!profile) return;
  const { dateKey, mask, size, name, sourceName } = req.body || {};
  const result = admin.setCustomDaily(dateKey, { mask, size, name, sourceName }, profile.id);
  if (result.error) return fail(res, result.error, 400, { targetCells: result.targetCells, budget: result.budget });
  ok(res, { entry: result.entry, budget: result.budget });
}));

app.post('/api/admin/custom/daily/clear', guard((req, res) => {
  if (!requireAdmin(req, res)) return;
  const result = admin.clearCustomDaily(req.body?.dateKey);
  if (result.error) return fail(res, result.error);
  ok(res, { cleared: true });
}));

app.post('/api/admin/custom/battle', guard((req, res) => {
  const profile = requireAdmin(req, res);
  if (!profile) return;
  const { eventId, pixels, palette, size, name, sourceName } = req.body || {};
  const result = admin.setCustomBattle(eventId, { pixels, palette, size, name, sourceName }, profile.id);
  if (result.error) return fail(res, result.error);
  ok(res, { entry: result.entry });
}));

app.post('/api/admin/custom/battle/clear', guard((req, res) => {
  if (!requireAdmin(req, res)) return;
  const result = admin.clearCustomBattle(req.body?.eventId);
  if (result.error) return fail(res, result.error);
  ok(res, { cleared: true });
}));

// ═══════════════════════════════════════════════════════════════
// WEBSOCKET
// PvP тримає власний стан у ws; Battle використовує підписку на клан.
// ═══════════════════════════════════════════════════════════════
const clanSockets = new Map(); // clanId -> Set<ws>

function broadcastToClan(clanId, msg) {
  if (!clanId) return;
  const set = clanSockets.get(clanId);
  if (!set) return;
  const data = JSON.stringify(msg);
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

function subscribeClan(ws, clanId) {
  unsubscribeClan(ws);
  if (!clanId) return;
  if (!clanSockets.has(clanId)) clanSockets.set(clanId, new Set());
  clanSockets.get(clanId).add(ws);
  ws._clanId = clanId;
}

function unsubscribeClan(ws) {
  if (!ws._clanId) return;
  const set = clanSockets.get(ws._clanId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) clanSockets.delete(ws._clanId);
  }
  ws._clanId = null;
}

/**
 * Ідентичність із WebSocket-рукостискання.
 *
 * Браузер надсилає куку сесії разом із запитом на апгрейд, тому клієнту
 * не потрібно передавати жодних токенів у самому повідомленні. Це також
 * єдиний спосіб дізнатися власника акаунта: httpOnly-куку JS не бачить
 * і не може вкласти її в тіло повідомлення.
 */
function identityFromHandshake(request) {
  const cookies = auth.parseCookies(request?.headers?.cookie);
  const token = cookies[auth.COOKIE_NAME];
  if (!token) return null;
  const resolved = auth.resolveSession(token);
  return resolved ? resolved.profile.id : null;
}

wss.on('connection', (ws, request) => {
  ws.isAlive = true;
  ws._profileId = identityFromHandshake(request);
  admin.noteSocketOpen(ws._profileId);
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Підписка на трансляцію клану — єдине WS-повідомлення режиму Battle.
    if (msg.type === 'battle_subscribe') {
      // Спершу акаунт із куки, потім гостьовий токен. Профіль тут НЕ
      // створюємо: підписка не повинна плодити сміттєві профілі.
      const profile =
        (ws._profileId && profiles.getById(ws._profileId)) ||
        profiles.findByToken(msg.token);
      subscribeClan(ws, profile?.clanId || null);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'battle_subscribed', clanId: profile?.clanId || null }));
      }
      return;
    }
    if (msg.type === 'battle_unsubscribe') {
      unsubscribeClan(ws);
      return;
    }

    // Решта — PvP.
    rooms.handleMessage(ws, msg);
  });

  ws.on('close', () => {
    admin.noteSocketClose(ws._profileId);
    unsubscribeClan(ws);
    rooms.handleDisconnect(ws);
  });
});

// Пінг мертвих сокетів — без цього обірвані мобільні з'єднання висять годинами.
const pingTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// ═══════════════════════════════════════════════════════════════
// ФОНОВІ ЗАДАЧІ
// ═══════════════════════════════════════════════════════════════
const sweepTimer = setInterval(() => {
  rooms.sweepRooms();
  battle.finalizeExpired();
  auth.sweepSessions();       // прострочені сесії не мають лежати в базі вічно
  auth.sweepRateLimits();     // мапи спроб входу не мають рости безмежно
  admin.sweepPresence();        // забуваємо тих, хто пішов
  rankings.closePendingDays();  // підбиваємо доби, що минули
  rankings.runWeeklyPromotion(); // ідемпотентне — спрацює раз на тиждень
}, 60000);

// Піднімаємо поточні події на старті, щоб вони існували до першого гравця.
for (const periodId of Object.keys(battle.PERIODS)) {
  battle.getCurrentEvent(periodId);
}

// Сервер міг простояти кілька діб — доганяємо пропущені підсумки.
const caughtUp = rankings.closePendingDays();
if (caughtUp.length) console.log(`   Підбито пропущених діб: ${caughtUp.join(', ')}`);
rankings.runWeeklyPromotion();

// ═══════════════════════════════════════════════════════════════
// СТАРТ І КОРЕКТНЕ ЗАВЕРШЕННЯ
// ═══════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🎮 Площа — сервер на http://localhost:${PORT}`);
  console.log(`   Щоденний виклик: ${daily.getPuzzle().artName} (ціль ${daily.getPuzzle().targetCells} клітинок)`);
  console.log(admin.adminConfigured()
    ? `   Адмінка: /admin (${admin.adminEmails().length} адміністратор(ів))`
    : '   Адмінка вимкнена — задай PLOSHA_ADMIN_EMAILS, щоб увімкнути');
});

function shutdown(signal) {
  console.log(`\n[${signal}] Зупинка, зберігаємо стан…`);
  clearInterval(pingTimer);
  clearInterval(sweepTimer);
  store.saveSync();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server };
