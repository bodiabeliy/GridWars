'use strict';
/**
 * Завантаження картинок на диск — поки що лише аватарки кланів.
 *
 * ── ЧОМУ НЕ В БАЗІ ────────────────────────────────────────────────
 * Уся база — один JSON-файл, який `store.js` переписує цілком на кожен
 * скид. Аватарка в base64 всередині запису клану роздула б кожен такий
 * запис на сотні кілобайт, і звичайний мазок у Pixel Art Battle почав би
 * коштувати дорожче за сам мазок. Тому байти лежать файлом, а в базі —
 * лише імʼя й версія.
 *
 * ── ЧОМУ НЕ ВІРИМО КЛІЄНТУ ────────────────────────────────────────
 * Ані заявлений MIME, ані розширення нічого не гарантують: і те, і те
 * підставляється в один рядок. Формат визначаємо сигнатурою файлу,
 * а розміри читаємо з заголовка — інакше 30-кілобайтний PNG може
 * оголосити себе полотном 20000×20000 і покласти памʼять браузера,
 * який спробує його намалювати.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const UPLOADS_DIR = path.join(store.DATA_DIR, 'uploads');
const CLAN_AVATAR_DIR = path.join(UPLOADS_DIR, 'clans');

/** Публічний префікс, під яким сервер віддає ці файли. */
const CLAN_AVATAR_URL = '/uploads/clans';

// Клієнт стискає аватарку до 128×128 PNG — це десятки кілобайт.
// 192 КБ лишає запас на інші кодеки й не пролазить крізь ліміт тіла
// запиту (256 КБ у express.json).
const MAX_BYTES = 192 * 1024;
const MAX_SIDE = 512;

const VERSION_LEN = 8;
const EXT_BY_FORMAT = { png: 'png', jpeg: 'jpg', webp: 'webp' };
const MIME_BY_FORMAT = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

// Імена генеруємо самі, тож будь-що інше — спроба вийти за теку.
const SAFE_NAME_RE = /^[a-zA-Z0-9-]{1,64}-[a-f0-9]{8}\.(png|jpg|webp)$/;

// ═══════════════════════════════════════════════════════════════
// РОЗПІЗНАВАННЯ ФОРМАТУ
// ═══════════════════════════════════════════════════════════════

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Формат за сигнатурою або null. Розширення й MIME не читаються свідомо. */
function sniffFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Сторони зображення із заголовка, без декодування пікселів.
 * null означає «заголовок нечитний» — такий файл ми не приймаємо.
 */
function readDimensions(buf, format) {
  try {
    if (format === 'png') return readPngSize(buf);
    if (format === 'jpeg') return readJpegSize(buf);
    if (format === 'webp') return readWebpSize(buf);
  } catch {
    return null;
  }
  return null;
}

function readPngSize(buf) {
  // IHDR завжди перший чанк і завжди на цих зміщеннях.
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readJpegSize(buf) {
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    // SOF0…SOF15 несуть розміри; C4/C8/CC — це таблиці, не кадр.
    const isSof = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: buf.readUInt16BE(pos + 5), width: buf.readUInt16BE(pos + 7) };
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2) return null;
    pos += 2 + len;
  }
  return null;
}

function readWebpSize(buf) {
  const chunk = buf.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const b0 = buf[21]; const b1 = buf[22]; const b2 = buf[23]; const b3 = buf[24];
    return {
      width: 1 + (((b1 & 0x3f) << 8) | b0),
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
    };
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════
// ПРИЙОМ БАЙТІВ
// ═══════════════════════════════════════════════════════════════

/**
 * Приймає Buffer, data URL або «голий» base64 — клієнт шле саме data URL
 * із canvas.toDataURL(). Довжину рядка перевіряємо ДО декодування, щоб
 * мегабайтне тіло не перетворювалось на мегабайтний Buffer у памʼяті.
 */
function decodeInput(input) {
  if (Buffer.isBuffer(input)) return { buffer: input };
  if (typeof input !== 'string' || !input.trim()) return { error: 'Файл не передано' };

  const raw = input.trim();
  const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1;
  if (raw.startsWith('data:') && comma < 0) return { error: 'Пошкоджені дані картинки' };
  const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;

  // base64 «розпухає» рівно на третину — з невеликим запасом на переноси рядків.
  if (b64.length > MAX_BYTES * 1.4) return { error: `Файл завеликий, максимум ${Math.round(MAX_BYTES / 1024)} КБ` };

  const buffer = Buffer.from(b64, 'base64');
  if (!buffer.length) return { error: 'Пошкоджені дані картинки' };
  return { buffer };
}

/** Повна перевірка байтів. Повертає { buffer, format, mime, ext, width, height } або { error }. */
function validateImage(input) {
  const decoded = decodeInput(input);
  if (decoded.error) return decoded;
  const { buffer } = decoded;

  if (buffer.length > MAX_BYTES) {
    return { error: `Файл завеликий, максимум ${Math.round(MAX_BYTES / 1024)} КБ` };
  }
  const format = sniffFormat(buffer);
  if (!format) return { error: 'Підтримуються лише PNG, JPEG і WebP' };

  const size = readDimensions(buffer, format);
  if (!size || !size.width || !size.height) return { error: 'Не вдалося прочитати картинку' };
  if (size.width > MAX_SIDE || size.height > MAX_SIDE) {
    return { error: `Максимальний розмір — ${MAX_SIDE}×${MAX_SIDE}` };
  }

  return {
    buffer,
    format,
    ext: EXT_BY_FORMAT[format],
    mime: MIME_BY_FORMAT[format],
    width: size.width,
    height: size.height,
  };
}

// ═══════════════════════════════════════════════════════════════
// ЗАПИС І ВИДАЛЕННЯ
// ═══════════════════════════════════════════════════════════════

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/** Версія = початок хешу вмісту: імʼя файлу змінюється разом із картинкою. */
function versionOf(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex').slice(0, VERSION_LEN);
}

/**
 * Зберігає аватарку клану.
 *
 * Імʼя містить версію, тому кожна нова картинка — новий URL, і кеш
 * браузера скидати не треба: старий URL просто перестає згадуватись.
 *
 * @returns {{file:string,version:string,mime:string,bytes:number,width:number,height:number,url:string}|{error:string}}
 */
function saveClanAvatar(clanId, input, { replaces = null } = {}) {
  const checked = validateImage(input);
  if (checked.error) return checked;

  const safeId = String(clanId || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
  if (!safeId) return { error: 'Клан не знайдено' };

  const version = versionOf(checked.buffer);
  const file = `${safeId}-${version}.${checked.ext}`;
  const target = path.join(CLAN_AVATAR_DIR, file);
  const tmp = `${target}.tmp`;

  try {
    ensureDir(CLAN_AVATAR_DIR);
    // Запис через tmp + rename: обірваний процес не лишить напівфайл,
    // на який уже посилається база.
    fs.writeFileSync(tmp, checked.buffer);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error('[uploads] Не вдалося зберегти аватарку:', err.message);
    return { error: 'Не вдалося зберегти картинку' };
  }

  // Стару прибираємо лише після успішного запису нової.
  if (replaces && replaces !== file) removeClanAvatar(replaces);

  return {
    file,
    version,
    mime: checked.mime,
    bytes: checked.buffer.length,
    width: checked.width,
    height: checked.height,
    url: clanAvatarUrl(file),
  };
}

/** Тихо видаляє файл аватарки. Відсутній файл — не помилка. */
function removeClanAvatar(file) {
  const full = clanAvatarPath(file);
  if (!full) return false;
  try {
    fs.unlinkSync(full);
    return true;
  } catch {
    return false;
  }
}

/** Абсолютний шлях для роздачі. null, якщо імʼя не наше — захист від «../». */
function clanAvatarPath(file) {
  if (typeof file !== 'string' || !SAFE_NAME_RE.test(file)) return null;
  return path.join(CLAN_AVATAR_DIR, file);
}

function clanAvatarUrl(file) {
  return typeof file === 'string' && SAFE_NAME_RE.test(file) ? `${CLAN_AVATAR_URL}/${file}` : null;
}

module.exports = {
  UPLOADS_DIR,
  CLAN_AVATAR_DIR,
  CLAN_AVATAR_URL,
  MAX_BYTES,
  MAX_SIDE,
  sniffFormat,
  readDimensions,
  validateImage,
  saveClanAvatar,
  removeClanAvatar,
  clanAvatarPath,
  clanAvatarUrl,
};
