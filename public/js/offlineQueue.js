/**
 * Черга результатів, зіграних без мережі.
 *
 * ── ЧОМУ IndexedDB, А НЕ localStorage ────────────────────────────
 * localStorage синхронний — запис блокує кадр рівно тоді, коли гравець
 * дивиться на екран результатів. Він же спільний на весь застосунок і
 * впирається у ~5 МБ разом з усім іншим, що ми там тримаємо (токен,
 * мова, прапорці PWA). Черга матчів має власне сховище з власною
 * квотою й не заважає нікому.
 *
 * ── ЧОМУ ЗАПИС НЕ МІСТИТЬ РАХУНКУ ────────────────────────────────
 * Рахунок рахує сервер, переграючи ходи, — так само як у щоденному
 * виклику (daily.replay). Запис із власним рахунком фармився б за
 * десять секунд через DevTools, тому тут лише зерно, ходи й час.
 *
 * ── ДЕГРАДАЦІЯ ───────────────────────────────────────────────────
 * Модуль не має права впасти на імпорті: у jsdom (test/client.js) і в
 * приватному режимі Safari IndexedDB може не бути взагалі. Тоді черга
 * живе в пам'яті вкладки, а UI чесно про це попереджає — краще втратити
 * результат після закриття вкладки, ніж не дати зіграти.
 */

const DB_NAME = 'plosha';
const DB_VERSION = 1;
const STORE = 'pvpQueue';

/**
 * Стеля черги. 50 матчів — це кількадесят кілобайт, у квоту ми не
 * впираємось; обмеження потрібне не заради місця, а заради діагностики.
 * Півсотні несинхронізованих результатів означають зламану синхронізацію,
 * і тиха ротація записів ховала б поломку замість того, щоб її показати.
 */
export const MAX_QUEUE = 50;

/**
 * Затримки між спробами. Перша коротка — мережа часто повертається за
 * секунди; далі рідше, щоб не гріти батарею в тунелі метро.
 */
const BACKOFF_MS = [5e3, 15e3, 45e3, 120e3, 300e3, 900e3];

/** Після стількох невдач автоспроби припиняються, але запис лишається. */
const STALL_AFTER = 12;

/** Фоновий тик потрібен лише поки є що надсилати. */
const TICK_MS = 30e3;

// ══════════════════════════════════════════════════════════════
// СХОВИЩЕ
// ══════════════════════════════════════════════════════════════
let dbPromise = null;
let storageOk = true;

/** Запасне сховище на випадок відсутнього IndexedDB — лише на цю вкладку. */
const memory = new Map();

function hasIdb() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB заблоковано іншою вкладкою'));
  });
  return dbPromise;
}

/** Обгортка над однією транзакцією: IndexedDB подієвий, решта коду — ні. */
function tx(mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        let out;
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('Транзакцію перервано'));
        const req = fn(t.objectStore(STORE));
        if (req) req.onsuccess = () => { out = req.result; };
      })
  );
}

async function dbAll() {
  if (!hasIdb() || !storageOk) return [...memory.values()];
  try {
    return (await tx('readonly', (s) => s.getAll())) || [];
  } catch {
    storageOk = false;
    return [...memory.values()];
  }
}

async function dbPut(rec) {
  memory.set(rec.id, rec);
  if (!hasIdb() || !storageOk) return false;
  try {
    await tx('readwrite', (s) => s.put(rec));
    memory.delete(rec.id); // у сховищі є свіжіша копія, дубль у пам'яті зайвий
    return true;
  } catch {
    storageOk = false;
    return false;
  }
}

async function dbDel(id) {
  memory.delete(id);
  if (!hasIdb() || !storageOk) return;
  try {
    await tx('readwrite', (s) => s.delete(id));
  } catch {
    storageOk = false;
  }
}

// ══════════════════════════════════════════════════════════════
// ІДЕНТИФІКАТОРИ
// ══════════════════════════════════════════════════════════════

/**
 * crypto.randomUUID доступний лише в захищеному контексті, а гру
 * запускають і по http у локальній мережі. Тому три рівні: рідний UUID →
 * випадкові байти → Math.random. Ключ має бути унікальним, а не
 * криптостійким, тож останній рівень прийнятний.
 */
export function uuid() {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ══════════════════════════════════════════════════════════════
// СТАН ЗВ'ЯЗКУ
// ══════════════════════════════════════════════════════════════

/**
 * navigator.onLine означає лише «є мережевий інтерфейс». За captive
 * portal у кав'ярні він каже true, а кожен запит повертає сторінку
 * входу. Тому прапорець — це здогад, а результат реального запиту —
 * факт, і факт завжди сильніший.
 */
let online = true;
let lastFailureAt = 0;

export function isOnline() {
  return online;
}

export function noteNetworkOk() {
  const was = online;
  online = true;
  lastFailureAt = 0;
  if (!was) emitChange();
  flushQueue('network-ok');
}

export function noteNetworkFail() {
  const was = online;
  online = false;
  lastFailureAt = Date.now();
  if (was) emitChange();
}

// ══════════════════════════════════════════════════════════════
// ПІДПИСКА
// ══════════════════════════════════════════════════════════════
const listeners = new Set();
let cachedSummary = { total: 0, pending: 0, rejected: 0, stalled: 0, storageOk: true, online: true };

export function onQueueChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function emitChange() {
  cachedSummary = await summary();
  listeners.forEach((fn) => {
    try {
      fn(cachedSummary);
    } catch (err) {
      console.warn('[offlineQueue] підписник впав:', err.message);
    }
  });
}

export function lastSummary() {
  return cachedSummary;
}

export async function summary() {
  const all = await dbAll();
  return {
    total: all.length,
    pending: all.filter((r) => r.state === 'pending').length,
    rejected: all.filter((r) => r.state === 'rejected').length,
    stalled: all.filter((r) => r.state === 'stalled').length,
    needsAccount: all.filter((r) => r.code === 'account_required').length,
    storageOk,
    online,
  };
}

export async function listQueue() {
  const all = await dbAll();
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

// ══════════════════════════════════════════════════════════════
// НАПОВНЕННЯ ЧЕРГИ
// ══════════════════════════════════════════════════════════════

/**
 * Кладе матч у чергу. payload.idempotencyKey стає ключем запису, тож
 * повторний виклик із тим самим ключем оновлює той самий рядок, а не
 * створює другий, — це і є дедуплікація на клієнті.
 *
 * @returns {Promise<{ok:boolean, id?:string, reason?:string, persisted?:boolean}>}
 */
export async function queueMatch(payload) {
  if (!payload || !payload.idempotencyKey) {
    return { ok: false, reason: 'no-key' };
  }
  const all = await dbAll();
  const known = all.find((r) => r.id === payload.idempotencyKey);
  if (known) return { ok: true, id: known.id, persisted: storageOk, duplicate: true };

  if (all.length >= MAX_QUEUE) {
    // Свідомо НЕ витісняємо старіші записи: вони вже зароблені, а
    // мовчазна втрата зароблених очок гірша за чесну відмову.
    return { ok: false, reason: 'full', limit: MAX_QUEUE };
  }

  const now = Date.now();
  const rec = {
    id: payload.idempotencyKey,
    payload,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    code: null,
    result: null,
    createdAt: now,
    updatedAt: now,
  };
  const persisted = await dbPut(rec);
  await emitChange();
  return { ok: true, id: rec.id, persisted };
}

/** Прибирає запис — лише за явним рішенням гравця. */
export async function discardRecord(id) {
  await dbDel(id);
  await emitChange();
}

// ══════════════════════════════════════════════════════════════
// НАДСИЛАННЯ
// ══════════════════════════════════════════════════════════════
let endpoint = '/api/pvp/bot/result';
let headersFn = () => ({});
let flushing = null;
let ticker = null;

/**
 * @param {object} opts
 * @param {string} [opts.endpoint] куди надсилати матч
 * @param {Function} [opts.headers] додаткові заголовки (токен гостя, ім'я)
 */
export function initOfflineQueue(opts = {}) {
  if (opts.endpoint) endpoint = opts.endpoint;
  if (opts.headers) headersFn = opts.headers;

  online = typeof navigator === 'undefined' || navigator.onLine !== false;

  if (typeof window !== 'undefined' && window.addEventListener) {
    // Повернення мережі — найдешевший і найточніший привід спробувати ще раз.
    window.addEventListener('online', () => noteNetworkOk());
    window.addEventListener('offline', () => noteNetworkFail());
  }
  // Вкладку в фоні браузер присипляє разом із таймерами; повернення
  // на екран — це фактично «старт застосунку» вдруге.
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) flushQueue('visible');
    });
  }

  // Старт застосунку: у черзі може лежати вчорашній матч.
  emitChange().then(() => flushQueue('start'));
  return queueReady();
}

export function queueReady() {
  return dbAll().then(() => storageOk);
}

function backoffFor(attempts) {
  return BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)];
}

function scheduleTick(records) {
  if (typeof setTimeout !== 'function') return;
  const due = records.some((r) => r.state === 'pending');
  if (!due) {
    if (ticker) clearTimeout(ticker);
    ticker = null;
    return;
  }
  if (ticker) return;
  ticker = setTimeout(() => {
    ticker = null;
    flushQueue('tick');
  }, TICK_MS);
}

/**
 * Надсилає все, чий час настав. Одночасно виконується лише один прохід —
 * інакше подія online, тик і кнопка «Синхронізувати» надіслали б той
 * самий матч тричі.
 *
 * @returns {Promise<{sent:number, failed:number, rejected:number, skipped:number, offline:boolean}>}
 */
export function flushQueue(reason = 'manual') {
  if (flushing) return flushing;
  flushing = doFlush(reason).finally(() => { flushing = null; });
  return flushing;
}

async function doFlush(reason) {
  const out = { sent: 0, failed: 0, rejected: 0, skipped: 0, offline: false, reason, results: [] };
  const manual = reason === 'manual';
  let all = await listQueue();
  if (!all.length) {
    scheduleTick(all);
    return out;
  }
  if (!online && !manual) {
    out.offline = true;
    out.skipped = all.length;
    return out;
  }

  const now = Date.now();
  for (const rec of all) {
    if (rec.state === 'rejected') { out.skipped++; continue; }
    if (rec.state === 'stalled' && !manual) { out.skipped++; continue; }
    if (!manual && rec.nextAttemptAt > now) { out.skipped++; continue; }

    const res = await send(rec);
    if (res.kind === 'ok') {
      out.sent++;
      out.results.push({ id: rec.id, data: res.result });
    } else if (res.kind === 'rejected') out.rejected++;
    else {
      out.failed++;
      // Обрив на першому ж записі означає, що мережі немає взагалі —
      // решту черги немає сенсу довбати зараз.
      if (res.kind === 'network') { out.offline = true; break; }
    }
  }

  all = await listQueue();
  scheduleTick(all);
  await emitChange();
  return out;
}

async function send(rec) {
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headersFn() },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify(rec.payload),
    });
  } catch (err) {
    noteNetworkFail();
    await markFailed(rec, err.message || 'network', null);
    return { kind: 'network' };
  }

  // Відповідь дійшла — мережа є, хай навіть сервер відмовив. Прапорець
  // ставимо напряму, а не через noteNetworkOk: той сам смикає flushQueue,
  // а ми зараз усередині нього.
  online = true;
  lastFailureAt = 0;

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (res.ok && data && data.ok !== false) {
    await dbDel(rec.id);
    return { kind: 'ok', result: data };
  }

  const code = data?.code || null;
  const message = data?.error || `HTTP ${res.status}`;

  // Що повторюємо, а що ні:
  //  5xx, 429, 408 — проблема сервера чи темпу, матч не винен;
  //  401 — гравець може увійти в акаунт і забрати очки пізніше;
  //  404/405 — клієнт із кеша PWA буває свіжішим за сервер під час
  //            викатки; оголосити чесний матч «відхиленим» через це
  //            означало б зіпсувати результат чужою помилкою.
  const retryable =
    res.status >= 500 ||
    res.status === 429 ||
    res.status === 408 ||
    res.status === 401 ||
    res.status === 404 ||
    res.status === 405;
  if (retryable) {
    await markFailed(rec, message, code);
    return { kind: 'retry' };
  }

  // Решта 4xx — сервер перевірив ходи й не прийняв. Запис лишається
  // видимим: гравець має дізнатися, що матч не зарахували, а не
  // здогадуватись, куди він зник.
  await update(rec, { state: 'rejected', lastError: message, code });
  return { kind: 'rejected', error: message };
}

async function markFailed(rec, message, code) {
  const attempts = rec.attempts + 1;
  await update(rec, {
    state: attempts >= STALL_AFTER ? 'stalled' : 'pending',
    attempts,
    nextAttemptAt: Date.now() + backoffFor(attempts - 1),
    lastError: message,
    code,
  });
}

async function update(rec, patch) {
  await dbPut({ ...rec, ...patch, updatedAt: Date.now() });
}
