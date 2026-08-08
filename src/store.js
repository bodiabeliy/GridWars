'use strict';
/**
 * Шар персистентності на JSON-файлі.
 *
 * Свідоме рішення: без нативних залежностей (sqlite/postgres), щоб
 * `npm install` лишався тривіальним і проєкт піднімався будь-де.
 * Обсяги тут невеликі — профілі, клани, денні таблиці, журнали подій.
 *
 * Запис атомарний (tmp -> rename) і відкладений (debounce), тому
 * часті ходи в Pixel Art Battle не б'ють по диску на кожен клік.
 *
 * Інтерфейс навмисно вузький — коли знадобиться реальна БД,
 * замінюється лише цей файл.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.PLOSHA_DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const TMP_FILE = path.join(DATA_DIR, 'db.tmp.json');
const FLUSH_DELAY = 800;

const EMPTY_DB = {
  version: 4,
  dailyResults: {}, // 'YYYY-MM-DD' -> підбитий підсумок доби з нарахованими RP
  leagueWeeks: {},  // '2026-W31' -> факт проведення тижневого підвищення
  profiles: {},      // id -> профіль (гостьовий або привʼязаний до акаунта)
  tokenIndex: {},    // гостьовий token -> profileId
  accounts: {},      // accountId -> акаунт (пошта, хеш пароля)
  emailIndex: {},     // нормалізована пошта -> accountId
  sessions: {},      // sha256(токен сесії) -> { accountId, profileId, expiresAt }
  clans: {},         // id -> клан
  tagIndex: {},      // TAG -> clanId
  daily: {},         // 'YYYY-MM-DD' -> { entries: { profileId: спроба } }
  events: {},        // eventId -> подія Pixel Art Battle
  eventResults: {},  // eventId -> підсумкова таблиця
  wallets: {},       // profileId -> гаманець (економіка кидків, поки прихована)
  // Ключі вже зарахованих офлайн-матчів із ботом. Черга на клієнті
  // повторює надсилання до підтвердження, тож без цього запису
  // перевисланий матч нарахував би очки вдруге.
  botMatches: {},    // idempotencyKey -> { profileId, at, score, rp }
};

let db = null;
let flushTimer = null;
let writing = false;
let dirtyWhileWriting = false;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  ensureDir();
  if (!fs.existsSync(DB_FILE)) {
    db = structuredClone(EMPTY_DB);
    return db;
  }
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    db = { ...structuredClone(EMPTY_DB), ...parsed };
    // Досипаємо ключі, яких не було у старіших версіях файлу.
    for (const k of Object.keys(EMPTY_DB)) {
      if (db[k] === undefined) db[k] = structuredClone(EMPTY_DB[k]);
    }
  } catch (err) {
    console.error('[store] Не вдалося прочитати db.json, стартуємо з чистої бази:', err.message);
    // Не перезаписуємо зіпсований файл — відкладаємо його вбік для розбору.
    try {
      fs.renameSync(DB_FILE, `${DB_FILE}.corrupt.${Date.now()}`);
    } catch { /* ignore */ }
    db = structuredClone(EMPTY_DB);
  }
  return db;
}

function get() {
  if (!db) load();
  return db;
}

function writeNow() {
  if (!db) return;
  if (writing) {
    dirtyWhileWriting = true;
    return;
  }
  writing = true;
  const payload = JSON.stringify(db);
  ensureDir();
  fs.promises
    .writeFile(TMP_FILE, payload, 'utf8')
    .then(() => fs.promises.rename(TMP_FILE, DB_FILE))
    .catch((err) => console.error('[store] Помилка запису:', err.message))
    .finally(() => {
      writing = false;
      if (dirtyWhileWriting) {
        dirtyWhileWriting = false;
        scheduleFlush();
      }
    });
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    writeNow();
  }, FLUSH_DELAY);
}

/** Позначити базу зміненою — запис відбудеться пачкою. */
function save() {
  scheduleFlush();
}

/** Синхронний запис — для graceful shutdown. */
function saveSync() {
  if (!db) return;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    ensureDir();
    fs.writeFileSync(TMP_FILE, JSON.stringify(db), 'utf8');
    fs.renameSync(TMP_FILE, DB_FILE);
  } catch (err) {
    console.error('[store] Помилка синхронного запису:', err.message);
  }
}

/** Лише для тестів. */
function _reset() {
  db = structuredClone(EMPTY_DB);
}

module.exports = { get, load, save, saveSync, _reset, DB_FILE, DATA_DIR };
