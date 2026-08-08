'use strict';
/**
 * АДМІН-ПАНЕЛЬ: метрики, присутність онлайн, власний контент.
 *
 * ── ДОСТУП ───────────────────────────────────────────────────────
 * Список адміністраторів задається змінною PLOSHA_ADMIN_EMAILS
 * (через кому). Прапорця в базі свідомо немає: інакше той, хто отримав
 * доступ до бази, підвищив би себе до адміна. Змінна оточення потребує
 * доступу до самого сервера.
 *
 * ── ВЛАСНИЙ КОНТЕНТ ──────────────────────────────────────────────
 * Головоломки й картинки генеруються детерміновано з дати. Адмін може
 * підмінити їх власними — конвертованими з фотографії. Підміна
 * зберігається в базі й має пріоритет над генератором.
 */

const os = require('os');
const fs = require('fs');
const store = require('./store');
const profiles = require('./profiles');
const rating = require('./rating');
const { utcDayKey, utcDayNumber } = require('./rng');

const STARTED_AT = Date.now();

// ═══════════════════════════════════════════════════════════════
// ДОСТУП
// ═══════════════════════════════════════════════════════════════
/**
 * Список адміністраторів = PLOSHA_ADMIN_EMAILS + початковий адмін.
 *
 * Обидва джерела — оточення, не база. Це принципово: якби прапорець
 * «адмін» лежав у db.json, доступ до бази означав би можливість
 * підвищити себе.
 */
function adminEmails() {
  const listed = String(process.env.PLOSHA_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  // Початковий адмін входить у список автоматично, інакше довелося б
  // дублювати ту саму адресу у двох змінних і тримати їх синхронними.
  const bootstrap = (process.env.PLOSHA_ADMIN_EMAIL ?? 'admin@gmail.com').trim().toLowerCase();
  if (bootstrap && !listed.includes(bootstrap)) listed.push(bootstrap);

  return listed;
}

/**
 * Чи є адреса адміністраторською.
 *
 * Використовується не лише для доступу, а й у `auth.register()`, щоб
 * ніхто не міг зайняти адресу адміна раніше за нього самого. Раніше цю
 * роль виконувало підтвердження пошти — тепер її виконує ця перевірка.
 */
function isAdminEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  return !!clean && adminEmails().includes(clean);
}

function isAdmin(profile) {
  if (!profile || !profile.accountId) return false;
  const account = store.get().accounts[profile.accountId];
  if (!account) return false;
  return isAdminEmail(account.email);
}

function adminConfigured() {
  return adminEmails().length > 0;
}

// ═══════════════════════════════════════════════════════════════
// ПРИСУТНІСТЬ
// ═══════════════════════════════════════════════════════════════

/**
 * Хто зараз онлайн.
 *
 * WebSocket дає точну відповідь для тих, хто грає: сокет живий, поки
 * відкрита вкладка. Але щоденний виклик — це REST, і гравець може
 * розвʼязувати головоломку хвилинами без жодного сокета. Тому окремо
 * рахуємо і недавню HTTP-активність.
 */
const HTTP_ACTIVE_MS = 5 * 60000;
const httpSeen = new Map(); // profileId -> timestamp
let wsCount = 0;
const wsProfiles = new Map(); // profileId -> кількість сокетів

function noteHttp(profileId) {
  if (profileId) httpSeen.set(profileId, Date.now());
}

function noteSocketOpen(profileId) {
  wsCount++;
  if (profileId) wsProfiles.set(profileId, (wsProfiles.get(profileId) || 0) + 1);
}

function noteSocketClose(profileId) {
  wsCount = Math.max(0, wsCount - 1);
  if (!profileId) return;
  const n = (wsProfiles.get(profileId) || 1) - 1;
  if (n <= 0) wsProfiles.delete(profileId);
  else wsProfiles.set(profileId, n);
}

function sweepPresence() {
  const cutoff = Date.now() - HTTP_ACTIVE_MS;
  for (const [id, at] of httpSeen) if (at < cutoff) httpSeen.delete(id);
}

function onlineNow() {
  sweepPresence();
  // Обʼєднуємо джерела: одна людина з відкритою вкладкою і активними
  // запитами не має рахуватись двічі.
  const union = new Set([...wsProfiles.keys(), ...httpSeen.keys()]);
  const db = store.get();
  let accounts = 0;
  for (const id of union) {
    if (db.profiles[id]?.accountId) accounts++;
  }
  return {
    total: union.size,
    accounts,
    guests: union.size - accounts,
    sockets: wsCount,          // може бути більше за людей: кілька вкладок
    withSocket: wsProfiles.size,
    httpActive: httpSeen.size,
    windowMinutes: HTTP_ACTIVE_MS / 60000,
  };
}

// ═══════════════════════════════════════════════════════════════
// МЕТРИКИ
// ═══════════════════════════════════════════════════════════════
function dbSizeBytes() {
  try {
    return fs.statSync(store.DB_FILE).size;
  } catch {
    return 0;
  }
}

/** Скільки унікальних гравців зіграли щоденний виклик у ці дні. */
function activePlayers(days) {
  const db = store.get();
  const seen = new Set();
  const today = utcDayNumber();
  for (const [dateKey, day] of Object.entries(db.daily)) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dayNum = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
    if (today - dayNum >= days) continue;
    Object.keys(day.entries).forEach((id) => seen.add(id));
  }
  return seen.size;
}

/**
 * Хто найбільше зробив для події — топ найактивніших по всіх полотнах.
 *
 * Рахуємо саме розміщення, а не приріст: gain падає до нуля, щойно
 * полотно майже готове, і тоді найстаранніший гравець виглядав би
 * ледарем. Приріст лишається розвʼязувачем нічиїх.
 */
function topContributors(event, limit = 3) {
  const totals = new Map();
  for (const board of Object.values(event.boards || {})) {
    for (const [id, stat] of Object.entries(board.contributors || {})) {
      const acc = totals.get(id) || { placements: 0, gain: 0 };
      acc.placements += stat.placements || 0;
      acc.gain += stat.gain || 0;
      totals.set(id, acc);
    }
  }
  return [...totals.entries()]
    .sort((a, b) => b[1].placements - a[1].placements || b[1].gain - a[1].gain)
    .slice(0, limit)
    .map(([id, stat]) => ({
      name: profiles.getById(id)?.name || '—',
      placements: stat.placements,
      gain: stat.gain,
    }));
}

function metrics() {
  const db = store.get();
  const now = Date.now();
  const today = utcDayKey();
  const profileList = Object.values(db.profiles);
  const accountList = Object.values(db.accounts);

  const since = (ms) => now - ms;
  const newAccounts = (ms) => accountList.filter((a) => a.createdAt >= since(ms)).length;

  // ── Щоденний виклик
  const todayEntries = Object.values(db.daily[today]?.entries || {});
  const scores = todayEntries.map((e) => e.score).sort((a, b) => b - a);
  const avg = scores.length ? Math.round(scores.reduce((s, v) => s + v, 0) / scores.length) : 0;
  const median = scores.length ? scores[Math.floor(scores.length / 2)] : 0;
  // Ідеальне замощення трапляється надто рідко, щоб бути показником
  // дня — за нього нічого не видно. Покриття понад 90% ловить тих, хто
  // справді розвʼязав головоломку, і саме ця цифра цікава щодня.
  const over90 = todayEntries.filter((e) => (e.breakdown?.coverage || 0) > 0.9).length;
  const perfect = todayEntries.filter((e) => e.breakdown?.perfect).length;

  // Історія участі за 14 діб — для графіка динаміки.
  const history = [];
  for (let i = 13; i >= 0; i--) {
    const key = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const entries = Object.values(db.daily[key]?.entries || {});
    history.push({
      date: key,
      players: entries.length,
      avgScore: entries.length
        ? Math.round(entries.reduce((s, e) => s + e.score, 0) / entries.length)
        : 0,
      settled: !!db.dailyResults[key],
    });
  }

  // ── Кланові події
  const eventStats = Object.values(db.events)
    .filter((e) => e.status === 'active')
    .map((e) => ({
      id: e.id,
      periodId: e.periodId,
      size: e.size,
      endsAt: e.endsAt,
      clans: Object.keys(e.boards).length,
      topContributors: topContributors(e),
      custom: !!db.customBattle?.[e.id],
    }));

  // ── Ліги
  const ranked = profileList.filter((p) => p.accountId);
  const leagueCounts = new Map(rating.LEAGUES.map((l) => [l.id, 0]));
  let totalSeasonRp = 0;
  for (const p of ranked) {
    leagueCounts.set(p.league || 'bronze', (leagueCounts.get(p.league || 'bronze') || 0) + 1);
    totalSeasonRp += p.seasonRp || 0;
  }

  // ── Клани
  const clanList = Object.values(db.clans);
  const clanSizes = clanList.map((c) => c.members.length);

  const mem = process.memoryUsage();

  return {
    generatedAt: now,
    users: {
      total: profileList.length,
      accounts: accountList.length,
      guests: profileList.length - accountList.length,
      newToday: newAccounts(86400000),
      new7d: newAccounts(7 * 86400000),
      new30d: newAccounts(30 * 86400000),
      withCountry: profileList.filter((p) => p.country).length,
      withClan: profileList.filter((p) => p.clanId).length,
    },
    activity: {
      online: onlineNow(),
      dau: activePlayers(1),
      wau: activePlayers(7),
      mau: activePlayers(30),
      sessions: Object.keys(db.sessions).length,
    },
    daily: {
      dateKey: today,
      players: todayEntries.length,
      avgScore: avg,
      medianScore: median,
      topScore: scores[0] || 0,
      over90,
      perfect,
      custom: !!db.customDaily?.[today],
      history,
    },
    battle: {
      activeEvents: eventStats,
      customTargets: Object.keys(db.customBattle || {}).length,
    },
    clans: {
      total: clanList.length,
      members: clanSizes.reduce((s, v) => s + v, 0),
      avgSize: clanSizes.length
        ? Math.round((clanSizes.reduce((s, v) => s + v, 0) / clanSizes.length) * 10) / 10
        : 0,
      largest: clanSizes.length ? Math.max(...clanSizes) : 0,
      top: clanList
        .slice()
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 5)
        .map((c) => ({
          tag: c.tag, name: c.name, rating: c.rating, members: c.members.length,
          avatar: require('./clans').avatarFor(c), emoji: c.emoji,
        })),
    },
    leagues: rating.LEAGUES.map((l) => ({ ...l, count: leagueCounts.get(l.id) || 0 })),
    season: {
      key: rating.seasonKey(),
      totalRp: totalSeasonRp,
      avgRp: ranked.length ? Math.round(totalSeasonRp / ranked.length) : 0,
    },
    system: {
      uptimeMs: now - STARTED_AT,
      nodeVersion: process.version,
      platform: `${os.type()} ${os.release()}`,
      memoryMb: Math.round(mem.rss / 1048576),
      heapMb: Math.round(mem.heapUsed / 1048576),
      dbBytes: dbSizeBytes(),
      loadAvg: os.loadavg().map((v) => Math.round(v * 100) / 100),
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// ВЛАСНИЙ КОНТЕНТ
// ═══════════════════════════════════════════════════════════════

function ensureCustomStores() {
  const db = store.get();
  if (!db.customDaily) db.customDaily = {};
  if (!db.customBattle) db.customBattle = {};
  return db;
}

/**
 * Зберігає власний силует для щоденного виклику.
 *
 * Валідація тут не формальність: якщо ціль більша за сумарну площу
 * кидків дня, задача стає фізично нерозвʼязною, і це помітять усі
 * гравці світу одночасно.
 */
function setCustomDaily(dateKey, { mask, size, name, sourceName }, adminId) {
  const db = ensureCustomStores();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) return { error: 'Некоректна дата' };
  if (dateKey < utcDayKey()) return { error: 'Не можна змінювати минулу добу' };

  const side = Number(size);
  if (!Number.isInteger(side) || side < 8 || side > 32) return { error: 'Розмір поля 8–32' };
  if (!Array.isArray(mask) || mask.length !== side * side) {
    return { error: 'Маска не відповідає розміру поля' };
  }

  const clean = mask.map((v) => (v ? 1 : 0));
  const targetCells = clean.reduce((s, v) => s + v, 0);
  if (targetCells < 12) return { error: 'Замало заповнених клітинок — фігура майже порожня' };

  // Бюджет дня рахує сам генератор кидків; імпортуємо ліниво, щоб
  // не створювати циклічну залежність із daily.js.
  const daily = require('./daily');
  const budget = daily.rollBudgetFor(dateKey);
  if (targetCells > budget * 0.9) {
    return {
      error: `Ціль ${targetCells} клітинок не вміщається в бюджет кидків дня (${budget}). Зменш деталізацію або збільш поріг.`,
      targetCells,
      budget,
    };
  }

  db.customDaily[dateKey] = {
    dateKey,
    size: side,
    mask: clean,
    targetCells,
    name: String(name || 'Власна фігура').slice(0, 40),
    sourceName: String(sourceName || '').slice(0, 120) || null,
    createdBy: adminId,
    createdAt: Date.now(),
  };
  store.save();
  daily.invalidate(dateKey);
  return { ok: true, entry: db.customDaily[dateKey], budget };
}

function clearCustomDaily(dateKey) {
  const db = ensureCustomStores();
  if (!db.customDaily[dateKey]) return { error: 'Для цієї доби немає власної фігури' };
  delete db.customDaily[dateKey];
  store.save();
  require('./daily').invalidate(dateKey);
  return { ok: true };
}

function getCustomDaily(dateKey) {
  return ensureCustomStores().customDaily[dateKey] || null;
}

/**
 * Зберігає власну картинку для кланової події.
 * Тут обмежень менше: полотно те саме, що в події, а «нерозвʼязного»
 * стану не буває — клан просто відтворює те, що дали.
 */
function setCustomBattle(eventId, { pixels, palette, size, name, sourceName }, adminId) {
  const db = ensureCustomStores();
  const battle = require('./pixelBattle');
  const event = db.events[eventId];
  if (!event) return { error: 'Подію не знайдено' };
  if (event.status !== 'active') return { error: 'Подію вже завершено' };

  const side = Number(size);
  if (side !== event.size) {
    return { error: `Розмір має бути ${event.size}×${event.size}, а не ${side}×${side}` };
  }
  if (!Array.isArray(pixels) || pixels.length !== side * side) {
    return { error: 'Пікселі не відповідають розміру полотна' };
  }
  if (!Array.isArray(palette) || !palette.length || palette.length > 64) {
    return { error: 'Палітра має містити від 1 до 64 кольорів' };
  }
  if (!palette.every((c) => /^#[0-9a-f]{6}$/i.test(String(c)))) {
    return { error: 'Кольори палітри мають бути у форматі #rrggbb' };
  }
  const clean = pixels.map((v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n < palette.length ? n : -1;
  });
  const filled = clean.filter((v) => v >= 0).length;
  if (filled < 20) return { error: 'Замало зафарбованих пікселів' };

  // Якщо клани вже почали малювати, підміна цілі знецінить їхню роботу.
  const started = Object.values(event.boards).some((b) => (b.placements || 0) > 0);
  if (started) {
    return { error: 'Клани вже почали малювати — підміна цілі знецінить їхню роботу. Дочекайся наступної події.' };
  }

  db.customBattle[eventId] = {
    eventId,
    size: side,
    pixels: clean,
    palette: palette.map((c) => String(c).toLowerCase()),
    filledCount: filled,
    name: String(name || 'Власна картинка').slice(0, 40),
    sourceName: String(sourceName || '').slice(0, 120) || null,
    createdBy: adminId,
    createdAt: Date.now(),
  };
  store.save();
  battle.invalidateTarget(eventId);
  return { ok: true, entry: db.customBattle[eventId] };
}

function clearCustomBattle(eventId) {
  const db = ensureCustomStores();
  if (!db.customBattle[eventId]) return { error: 'Для цієї події немає власної картинки' };
  delete db.customBattle[eventId];
  store.save();
  require('./pixelBattle').invalidateTarget(eventId);
  return { ok: true };
}

function getCustomBattle(eventId) {
  return ensureCustomStores().customBattle[eventId] || null;
}

function listCustom() {
  const db = ensureCustomStores();
  const strip = (e) => ({
    ...e,
    mask: undefined,
    pixels: undefined,
    // Прев'ю у списку не потрібне: масиви важкі, а показуємо лише зведення.
  });
  return {
    daily: Object.values(db.customDaily).sort((a, b) => (a.dateKey < b.dateKey ? 1 : -1)).map(strip),
    battle: Object.values(db.customBattle).sort((a, b) => b.createdAt - a.createdAt).map(strip),
  };
}

module.exports = {
  isAdmin,
  isAdminEmail,
  adminConfigured,
  adminEmails,
  noteHttp,
  noteSocketOpen,
  noteSocketClose,
  sweepPresence,
  onlineNow,
  metrics,
  setCustomDaily,
  clearCustomDaily,
  getCustomDaily,
  setCustomBattle,
  clearCustomBattle,
  getCustomBattle,
  listCustom,
};
