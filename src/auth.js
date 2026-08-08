'use strict';
/**
 * АКАУНТИ ТА СЕСІЇ.
 *
 * Раніше гравець ідентифікувався випадковим токеном у localStorage. Для
 * швидкого старту це добре, але рейтинг ставав безцінним: досить відкрити
 * вкладку в режимі інкогніто, щоб отримати новий "профіль" і накрутити
 * щоденний виклик скільки завгодно разів.
 *
 * Тепер є справжні акаунти: пошта + пароль, серверні сесії у httpOnly-куках.
 * Гостьовий режим лишився — грати можна без реєстрації, але все, що впливає
 * на рейтинг (лідерборд, клани, кланові події), вимагає акаунта.
 *
 * ── ЧОМУ САМЕ ТАК ────────────────────────────────────────────────
 * scrypt, а не bcrypt/argon2: він у стандартній бібліотеці Node, тож проєкт
 *   лишається без нативних залежностей. Параметри підібрані так, щоб один
 *   хеш займав ~100 мс — це робить перебір украденої бази дорогим.
 * httpOnly-кука, а не токен у localStorage: XSS не може її прочитати.
 *   SameSite=Lax блокує міжсайтові POST, тобто закриває CSRF без окремих
 *   токенів.
 * Токен сесії зберігається як SHA-256: витік бази не дає готових сесій.
 */

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const store = require('./store');
const profiles = require('./profiles');

// ── Параметри хешування. Формат рядка з версією, щоб колись можна було
//    прозоро перейти на сильніші параметри й перехешувати при вході.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SALT_BYTES = 16;

const SESSION_BYTES = 32;
const SESSION_TTL_MS = 30 * 86400000;        // 30 діб
const SESSION_RENEW_AFTER_MS = 86400000;     // подовжуємо не частіше разу на добу
const MAX_SESSIONS_PER_ACCOUNT = 10;
const COOKIE_NAME = 'plosha_session';

// ── Обмеження спроб. Тримаємо в пам'яті: після перезапуску скидається,
//    і це нормально — захист від перебору, а не аудит.
//
// ПОАКАУНТНИЙ лічильник. Ключ — сама пошта, БЕЗ IP.
// Раніше ключем була пара `пошта|IP`, і це зводило захист нанівець:
// лічильник починався з нуля щоразу, коли атакувальник міняв вихідну
// адресу, а проксі коштують копійки. Тепер бюджет здогадок належить
// акаунту, і рахується він разом по всіх джерелах.
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60000;
// Стеля навмисно 30 хв, а не година. Поакаунтне блокування — це завжди
// розмін: воно зупиняє перебір, але дає стороннім змогу навмисно
// замкнути чужий акаунт, надсилаючи хибні паролі. Півгодини робить
// перебір неспроможним (≈240 здогадок на добу замість необмежених),
// а таку «блокаду» — незручністю, а не втратою доступу.
const LOGIN_MAX_LOCK_MS = 30 * 60000;

// ПОАДРЕСНИЙ лічильник — окрема атака, окремий бюджет.
// Потрібен саме проти credential stuffing: там до кожного акаунта йде
// РІВНО ОДНА спроба, тож поакаунтний лічильник не спрацює ніколи.
// Спільний NAT (школа, мобільний оператор) робить надто жорсткий ліміт
// шкідливим для звичайних гравців, тому пороги налаштовуються.
const LOGIN_IP_MAX_FAILURES = Number(process.env.PLOSHA_LOGIN_IP_LIMIT || 40);
// Головний сигнал stuffing'у — не кількість спроб, а кількість РІЗНИХ
// адрес. За спільним NAT кожен мешканець помиляється у СВОЇЙ пошті;
// підбір по злитій базі перебирає чужі.
//
// Чому 20, а не менше. За однією адресою може стояти не тільки школа, а
// й мобільний оператор: CGNAT ховає за одним IP тисячі абонентів, і
// десяток чесних помилок за чверть години там — звичайна річ. Поріг має
// бути вищим за побутовий шум, інакше ми виб'ємо з гри цілого оператора.
// Поакаунтний лічильник вище однаково захищає кожен акаунт окремо, тож
// цей поріг ловить саме широту перебору, а не сам факт помилок.
const LOGIN_IP_MAX_EMAILS = Number(process.env.PLOSHA_LOGIN_IP_EMAILS || 20);
const LOGIN_IP_WINDOW_MS = 15 * 60000;
// Помітно нижча за поакаунтну: помилка в цьому лічильнику б'є по чужих
// людях, які просто поділяють адресу з порушником. Десять хвилин зупиняють
// перебір, але не виглядають як блокування сервісу.
const LOGIN_IP_MAX_LOCK_MS = 10 * 60000;
// Множину адрес не даємо рости безмежно: після порогу рахувати вже нічого.
const LOGIN_IP_TRACK_EMAILS = 64;

const REGISTER_MAX_PER_IP = Number(process.env.PLOSHA_REGISTER_LIMIT || 5);
const REGISTER_WINDOW_MS = 60 * 60000;

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

// Найпоширеніші паролі. Перевірка дешева, а від найгіршого вибору вбереже.
const WEAK_PASSWORDS = new Set([
  'password', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyui',
  'password1', 'password123', '11111111', '00000000', 'iloveyou', 'admin123',
  'welcome1', 'football', 'baseball', 'sunshine', 'princess', 'superman',
  'qwertyuiop', 'zxcvbnm', 'asdfghjkl', 'ploshcha', 'plosha123',
]);

// ═══════════════════════════════════════════════════════════════
// ПАРОЛІ
// ═══════════════════════════════════════════════════════════════
async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    'scrypt',
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$');
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, keyB64] = parts;
  let expected;
  try {
    expected = Buffer.from(keyB64, 'base64');
    const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    });
    // timingSafeEqual кидає на різній довжині — довжину вже узгодили вище.
    return crypto.timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// ВАЛІДАЦІЯ
// ═══════════════════════════════════════════════════════════════

/** Практичний, а не RFC-повний формат: відсіює очевидне сміття. */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * Дозволяє входити коротким логіном, а не лише поштою.
 *
 * Потрібно рівно одному акаунту — початковому адміністраторові, який
 * заходить як `admin`. Робити повноцінні логіни для всіх гравців тут
 * немає сенсу: це окремий індекс, окрема валідація й окремий простір
 * імен, який доведеться захищати від зайняття чужих ніків.
 *
 * Усе, що містить `@`, вважається поштою й не чіпається.
 */
function resolveLoginIdentifier(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw || raw.includes('@')) return normalizeEmail(raw);

  const adminLogin = (process.env.PLOSHA_ADMIN_LOGIN || 'admin').trim().toLowerCase();
  if (adminLogin && raw === adminLogin) {
    return normalizeEmail(process.env.PLOSHA_ADMIN_EMAIL || 'admin@gmail.com');
  }
  return raw;
}

function validateEmail(email) {
  const clean = normalizeEmail(email);
  if (!clean) return { error: 'Вкажи пошту' };
  if (clean.length > 254) return { error: 'Занадто довга адреса' };
  if (!EMAIL_RE.test(clean)) return { error: 'Некоректна адреса пошти' };
  return { email: clean };
}

function validatePassword(password, email) {
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD) return { error: `Пароль — щонайменше ${MIN_PASSWORD} символів` };
  if (pw.length > MAX_PASSWORD) return { error: 'Занадто довгий пароль' };
  if (WEAK_PASSWORDS.has(pw.toLowerCase())) return { error: 'Це один із найпоширеніших паролів — вибери інший' };
  if (/^(.)\1+$/.test(pw)) return { error: 'Пароль не може складатися з одного символу' };

  // Перевіряємо не всю локальну частину пошти цілком, а кожен її змістовний
  // фрагмент: "mykola.petrenko@..." має відхиляти і пароль "mykola123",
  // а не лише той, що містить "mykola.petrenko" повністю.
  const local = normalizeEmail(email).split('@')[0];
  const lower = pw.toLowerCase();
  const tokens = local.split(/[^a-z0-9]+/i).filter((t) => t.length >= 4);
  if (tokens.some((t) => lower.includes(t.toLowerCase()))) {
    return { error: 'Пароль не має містити твою пошту' };
  }
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════
// ОБМЕЖЕННЯ СПРОБ
// ═══════════════════════════════════════════════════════════════
const loginByEmail = new Map();     // пошта -> { count, firstAt, lockedUntil }
const loginByIp = new Map();        // ip -> { count, firstAt, lockedUntil, emails:Set }
const registerAttempts = new Map(); // ip -> { count, firstAt }

/** Експоненційна затримка: 1, 2, 4, 8… хвилин до вказаної стелі. */
function backoffMs(over, capMs) {
  return Math.min(capMs, 60000 * 2 ** Math.max(0, over));
}

/**
 * Перевіряє обидва бюджети й повертає ДОВШУ з двох затримок.
 *
 * `reason` потрібен лише для тексту відповіді: «ця мережа» і «цей акаунт» —
 * різні поради гравцеві. Жоден із варіантів не каже, чи існує пошта.
 */
function checkLoginAllowed(email, ip) {
  const now = Date.now();
  let retryAfterMs = 0;
  let reason = null;

  const byEmail = loginByEmail.get(normalizeEmail(email));
  if (byEmail && byEmail.lockedUntil > now) {
    retryAfterMs = byEmail.lockedUntil - now;
    reason = 'account';
  }

  const bySource = loginByIp.get(ip || '?');
  if (bySource && bySource.lockedUntil > now && bySource.lockedUntil - now > retryAfterMs) {
    retryAfterMs = bySource.lockedUntil - now;
    reason = 'source';
  }

  return retryAfterMs > 0 ? { ok: false, retryAfterMs, reason } : { ok: true };
}

function noteLoginFailure(email, ip) {
  const now = Date.now();
  const clean = normalizeEmail(email);

  // ── Бюджет акаунта
  let acc = loginByEmail.get(clean);
  if (!acc || now - acc.firstAt > LOGIN_WINDOW_MS) {
    acc = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  acc.count += 1;
  if (acc.count >= LOGIN_MAX_ATTEMPTS) {
    acc.lockedUntil = now + backoffMs(acc.count - LOGIN_MAX_ATTEMPTS, LOGIN_MAX_LOCK_MS);
  }
  loginByEmail.set(clean, acc);

  // ── Бюджет джерела
  const key = ip || '?';
  let src = loginByIp.get(key);
  if (!src || now - src.firstAt > LOGIN_IP_WINDOW_MS) {
    src = { count: 0, firstAt: now, lockedUntil: 0, emails: new Set() };
  }
  src.count += 1;
  if (src.emails.size < LOGIN_IP_TRACK_EMAILS) src.emails.add(clean);
  // Спрацьовує те, що перевищено раніше: обсяг спроб або широта перебору.
  const over = Math.max(
    src.count - LOGIN_IP_MAX_FAILURES,
    src.emails.size - LOGIN_IP_MAX_EMAILS
  );
  if (over >= 0) {
    src.lockedUntil = Math.max(src.lockedUntil, now + backoffMs(over, LOGIN_IP_MAX_LOCK_MS));
  }
  loginByIp.set(key, src);

  return acc;
}

/**
 * Вдалий вхід гасить бюджет АКАУНТА, але не бюджет джерела.
 *
 * Причина: одна робоча пара з украденої бази не повинна повертати
 * атакувальнику право перебирати решту. Для звичайного гравця це нічого
 * не змінює — поадресний лічильник рахує лише невдачі.
 */
function noteLoginSuccess(email) {
  loginByEmail.delete(normalizeEmail(email));
}

/**
 * Пошти, реєстрація яких уже в польоті.
 *
 * Живе поруч із лічильниками спроб, бо розв'язує ту саму задачу —
 * не дати кільком одночасним запитам побачити один і той самий стан.
 * Деталі — у коментарі всередині register().
 */
const pendingRegistrations = new Set();

function checkRegisterAllowed(ip) {
  const rec = registerAttempts.get(ip || '?');
  if (!rec) return { ok: true };
  if (Date.now() - rec.firstAt > REGISTER_WINDOW_MS) return { ok: true };
  if (rec.count >= REGISTER_MAX_PER_IP) {
    return { ok: false, retryAfterMs: rec.firstAt + REGISTER_WINDOW_MS - Date.now() };
  }
  return { ok: true };
}

function noteRegister(ip) {
  const key = ip || '?';
  const now = Date.now();
  let rec = registerAttempts.get(key);
  if (!rec || now - rec.firstAt > REGISTER_WINDOW_MS) rec = { count: 0, firstAt: now };
  rec.count += 1;
  registerAttempts.set(key, rec);
}

/** Періодичне прибирання, щоб мапи не росли безмежно. */
function sweepRateLimits() {
  const now = Date.now();
  for (const [k, v] of loginByEmail) {
    if (now - v.firstAt > LOGIN_WINDOW_MS && (!v.lockedUntil || now > v.lockedUntil)) {
      loginByEmail.delete(k);
    }
  }
  for (const [k, v] of loginByIp) {
    if (now - v.firstAt > LOGIN_IP_WINDOW_MS && (!v.lockedUntil || now > v.lockedUntil)) {
      loginByIp.delete(k);
    }
  }
  for (const [k, v] of registerAttempts) {
    if (now - v.firstAt > REGISTER_WINDOW_MS) registerAttempts.delete(k);
  }
}

// ═══════════════════════════════════════════════════════════════
// СЕСІЇ
// ═══════════════════════════════════════════════════════════════
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(accountId, profileId, meta = {}) {
  const db = store.get();
  const token = crypto.randomBytes(SESSION_BYTES).toString('base64url');
  const now = Date.now();
  db.sessions[hashToken(token)] = {
    accountId,
    profileId,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + SESSION_TTL_MS,
    ip: meta.ip || null,
    ua: (meta.ua || '').slice(0, 160) || null,
  };
  pruneSessions(accountId);
  store.save();
  return token;
}

/** Не даємо одному акаунту накопичувати сотні живих сесій. */
function pruneSessions(accountId) {
  const db = store.get();
  const mine = Object.entries(db.sessions)
    .filter(([, s]) => s.accountId === accountId)
    .sort((a, b) => b[1].lastSeenAt - a[1].lastSeenAt);
  mine.slice(MAX_SESSIONS_PER_ACCOUNT).forEach(([h]) => delete db.sessions[h]);
}

function resolveSession(token) {
  if (!token) return null;
  const db = store.get();
  const hash = hashToken(token);
  const session = db.sessions[hash];
  if (!session) return null;

  if (Date.now() > session.expiresAt) {
    delete db.sessions[hash];
    store.save();
    return null;
  }

  const account = db.accounts[session.accountId];
  const profile = db.profiles[session.profileId];
  if (!account || !profile) {
    delete db.sessions[hash];
    store.save();
    return null;
  }

  // Ковзне продовження, але не на кожен запит — інакше диск працює вхолосту.
  if (Date.now() - session.lastSeenAt > SESSION_RENEW_AFTER_MS) {
    session.lastSeenAt = Date.now();
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    store.save();
  }

  return { session, account, profile };
}

function destroySession(token) {
  if (!token) return false;
  const db = store.get();
  const hash = hashToken(token);
  if (!db.sessions[hash]) return false;
  delete db.sessions[hash];
  store.save();
  return true;
}

function destroyAllSessions(accountId, { exceptToken } = {}) {
  const db = store.get();
  const keep = exceptToken ? hashToken(exceptToken) : null;
  let removed = 0;
  for (const [hash, s] of Object.entries(db.sessions)) {
    if (s.accountId === accountId && hash !== keep) {
      delete db.sessions[hash];
      removed++;
    }
  }
  store.save();
  return removed;
}

function listSessions(accountId, currentToken) {
  const db = store.get();
  const currentHash = currentToken ? hashToken(currentToken) : null;
  return Object.entries(db.sessions)
    .filter(([, s]) => s.accountId === accountId)
    .map(([hash, s]) => ({
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      ip: s.ip,
      ua: s.ua,
      current: hash === currentHash,
    }))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

function sweepSessions() {
  const db = store.get();
  const now = Date.now();
  let removed = 0;
  for (const [hash, s] of Object.entries(db.sessions)) {
    if (now > s.expiresAt) {
      delete db.sessions[hash];
      removed++;
    }
  }
  if (removed) store.save();
  return removed;
}

// ═══════════════════════════════════════════════════════════════
// РЕЄСТРАЦІЯ
// ═══════════════════════════════════════════════════════════════

/**
 * Створює акаунт. Якщо передано guestProfileId, акаунт прив'язується до
 * ЦЬОГО профілю — гість не втрачає рейтинг, стрік і клан, які встиг набути.
 * Саме тому реєстрація не створює новий профіль, коли є що привласнити.
 */
async function register({ email, password, name, guestProfileId, ip, ua }) {
  const db = store.get();

  const limit = checkRegisterAllowed(ip);
  if (!limit.ok) {
    return { error: 'Забагато реєстрацій з цієї адреси. Спробуй пізніше.', retryAfterMs: limit.retryAfterMs };
  }

  const emailCheck = validateEmail(email);
  if (emailCheck.error) return { error: emailCheck.error };
  const pwCheck = validatePassword(password, emailCheck.email);
  if (pwCheck.error) return { error: pwCheck.error };

  const address = emailCheck.email;
  if (db.emailIndex[address] || pendingRegistrations.has(address)) {
    return { error: 'Ця пошта вже зареєстрована' };
  }

  // Адміністраторські адреси зайняти не можна.
  //
  // Це заміна тій ролі, яку раніше грало підтвердження пошти. Доступ до
  // адмінки дає сам факт володіння адресою зі списку, тож без цієї
  // перевірки будь-хто, хто вгадає адресу адміна й зареєструється на неї
  // ПЕРШИМ, отримає адмінку. Підтвердження пошти це закривало; тепер
  // закриває резервація.
  //
  // Наслідок для порядку дій: справжнього адміна спершу РЕЄСТРУЮТЬ як
  // звичайного гравця, і лише потім додають його адресу до списку.
  // Навпаки — не вийде, і це навмисно (див. SECURITY_CHECKLIST.md §6).
  if (require('./admin').isAdminEmail(address)) {
    return { error: 'Ця пошта вже зареєстрована' };
  }

  // ── РЕЗЕРВАЦІЯ ДО ПЕРШОГО await ───────────────────────────────────
  // hashPassword триває ~100 мс і на цей час повертає керування в цикл
  // подій. Усе, що перевірено ДО нього й записано ПІСЛЯ, — вікно гонки.
  // Через нього два одночасні запити з однією поштою створювали два
  // акаунти (другий перезаписував emailIndex, перший лишався привидом),
  // а N паралельних реєстрацій разом проходили ліміт, бо жодна ще не
  // встигла його інкрементувати.
  //
  // Обидва рядки нижче синхронні й виконуються в тому самому такті, що
  // й перевірки вище, тож вікна більше немає. Множина в пам'яті, а не в
  // базі: аварійна зупинка процесу не має лишати пошту заблокованою
  // назавжди записом, який нікому не належить.
  pendingRegistrations.add(address);
  noteRegister(ip);

  try {
    // Привласнюємо гостьовий профіль, якщо він існує і ще нічий.
    let profile = null;
    if (guestProfileId) {
      const candidate = db.profiles[guestProfileId];
      if (candidate && !candidate.accountId) profile = candidate;
    }
    const claimed = !!profile;
    if (!profile) profile = profiles.createProfile(name);
    else if (name) profiles.rename(profile.id, name);

    const accountId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    const now = Date.now();

    db.accounts[accountId] = {
      id: accountId,
      profileId: profile.id,
      email: address,
      passwordHash,
      createdAt: now,
      lastLoginAt: now,
      registrationIp: ip || null,
      passwordChangedAt: now,
    };
    db.emailIndex[address] = accountId;

    profile.accountId = accountId;
    profile.isGuest = false;
    // Токен гостя більше не потрібен: доступ тепер лише через сесію.
    if (profile.token) {
      delete db.tokenIndex[profile.token];
      delete profile.token;
    }

    store.save();

    const token = createSession(accountId, profile.id, { ip, ua });
    return { account: db.accounts[accountId], profile, token, claimed };
  } finally {
    // Знімаємо резервацію в будь-якому разі: збій хешування не має
    // залишати пошту недоступною до перезапуску.
    pendingRegistrations.delete(address);
  }
}

// ═══════════════════════════════════════════════════════════════
// ВХІД
// ═══════════════════════════════════════════════════════════════
async function login({ email, password, ip, ua }) {
  const db = store.get();

  // Логін розгортаємо в пошту ПЕРШИМ ділом, щоб лічильники спроб рахували
  // `admin` і `admin@gmail.com` як один акаунт, а не як два бюджети.
  const clean = resolveLoginIdentifier(email);

  // Перевірка стоїть ДО scrypt свідомо: заблокованій спробі не варто
  // коштувати серверу 100 мс обчислень.
  const allowed = checkLoginAllowed(clean, ip);
  if (!allowed.ok) {
    const mins = Math.ceil(allowed.retryAfterMs / 60000);
    return {
      error: allowed.reason === 'source'
        ? `Забагато невдалих спроб із цієї мережі. Спробуй через ${mins} хв.`
        : `Забагато спроб. Спробуй через ${mins} хв.`,
      retryAfterMs: allowed.retryAfterMs,
    };
  }

  const accountId = db.emailIndex[clean];
  const account = accountId ? db.accounts[accountId] : null;

  // Порівнюємо пароль навіть для неіснуючої пошти — інакше різниця в часі
  // відповіді підказує, які адреси зареєстровані.
  const stored = account
    ? account.passwordHash
    : 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(88);
  const good = await verifyPassword(password, stored);

  if (!account || !good) {
    const rec = noteLoginFailure(clean, ip);
    const left = Math.max(0, LOGIN_MAX_ATTEMPTS - rec.count);
    return {
      error: left > 0 && left <= 2
        ? `Невірна пошта або пароль. Залишилось спроб: ${left}.`
        : 'Невірна пошта або пароль',
    };
  }

  const profile = db.profiles[account.profileId];
  if (!profile) return { error: 'Профіль акаунта не знайдено' };

  noteLoginSuccess(clean);
  account.lastLoginAt = Date.now();
  store.save();

  const token = createSession(account.id, profile.id, { ip, ua });
  return { account, profile, token };
}

// ═══════════════════════════════════════════════════════════════
// ЗМІНА ПАРОЛЯ ТА ПІДТВЕРДЖЕННЯ ПОШТИ
// ═══════════════════════════════════════════════════════════════
async function changePassword({ accountId, currentPassword, newPassword, keepToken }) {
  const db = store.get();
  const account = db.accounts[accountId];
  if (!account) return { error: 'Акаунт не знайдено' };

  const good = await verifyPassword(currentPassword, account.passwordHash);
  if (!good) return { error: 'Поточний пароль невірний' };

  const check = validatePassword(newPassword, account.email);
  if (check.error) return { error: check.error };

  account.passwordHash = await hashPassword(newPassword);
  account.passwordChangedAt = Date.now();
  store.save();

  // Зміна пароля розлогінює решту пристроїв — так поводяться всі,
  // хто ставиться до безпеки серйозно.
  const closed = destroyAllSessions(accountId, { exceptToken: keepToken });
  return { ok: true, closedSessions: closed };
}

function getAccount(accountId) {
  return store.get().accounts[accountId] || null;
}

function accountByProfile(profileId) {
  const db = store.get();
  const profile = db.profiles[profileId];
  if (!profile || !profile.accountId) return null;
  return db.accounts[profile.accountId] || null;
}

/** Публічне подання акаунта — без хешів і токенів. */
function publicAccount(account) {
  if (!account) return null;
  return {
    email: account.email,
    createdAt: account.createdAt,
    lastLoginAt: account.lastLoginAt,
  };
}

/**
 * Чи має профіль право на рейтингові дії.
 * Саме ця функція — вся суть переходу на акаунти: гість грає скільки
 * завгодно, але на рейтинг впливає лише власник акаунта.
 */
function canRank(profile) {
  if (!profile || !profile.accountId) {
    return { ok: false, error: 'Для цієї дії потрібен акаунт', code: 'account_required' };
  }
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════
// КУКИ
// Парсимо й формуємо вручну — заради одного заголовка не варто
// тягнути cookie-parser.
// ═══════════════════════════════════════════════════════════════
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[k] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

function serializeCookie(name, value, { maxAgeMs, secure, clear = false } = {}) {
  const bits = [`${name}=${clear ? '' : encodeURIComponent(value)}`];
  bits.push('Path=/');
  bits.push('HttpOnly');
  bits.push('SameSite=Lax'); // блокує міжсайтові POST => CSRF закритий
  if (secure) bits.push('Secure');
  bits.push(clear ? 'Max-Age=0' : `Max-Age=${Math.floor((maxAgeMs ?? SESSION_TTL_MS) / 1000)}`);
  return bits.join('; ');
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_MS,
  MIN_PASSWORD,
  hashPassword,
  verifyPassword,
  validateEmail,
  validatePassword,
  normalizeEmail,
  resolveLoginIdentifier,
  register,
  login,
  changePassword,
  createSession,
  resolveSession,
  destroySession,
  destroyAllSessions,
  listSessions,
  sweepSessions,
  sweepRateLimits,
  getAccount,
  accountByProfile,
  publicAccount,
  canRank,
  parseCookies,
  serializeCookie,
};
