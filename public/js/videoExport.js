/**
 * ЕКСПОРТ ТАЙМЛАПСУ У ВІДЕО.
 *
 * Задача: перетворити журнал мазків клану на готовий до поширення файл.
 * Відтворення в canvas усередині сторінки ніхто не понесе в соцмережі —
 * потрібен саме файл.
 *
 * ── ЯК ЦЕ ПРАЦЮЄ ─────────────────────────────────────────────────
 * canvas.captureStream() + MediaRecorder — усе в браузері, без сервера
 * й без ffmpeg. Малюємо кадри у власне полотно, а потік із нього пишемо
 * в WebM або MP4 — залежно від того, що вміє браузер.
 *
 * ── ЧОМУ КАДР 9:16, А НЕ 1:1 ─────────────────────────────────────
 * Носій, заради якого це все робиться, — Reels і Stories. Квадрат там
 * віддає третину екрана під поля, і ролик програє будь-якому сусідньому
 * у стрічці. Портрет 1080×1920 забирає екран цілком.
 *
 * Полотно при цьому лишається квадратним — pixel-art не розтягнеш. Тож
 * портрет дає широкі поля зверху й знизу, і саме вони тут спроєктовані,
 * а не залишені порожніми: зверху клан і те, скільки вже відтворено,
 * знизу — хто саме доклався. Порожній градієнт на пів кадру виглядав би
 * як помилка верстки.
 *
 * ── ЧОМУ ТИТРИ ВСЕРЕДИНІ ОБРАНОЇ ТРИВАЛОСТІ ──────────────────────
 * «15 секунд» має означати файл на 15 секунд. Якщо додавати титри й
 * фінал понад обране, плеєр у грі показує одне, а файл виходить на
 * чотири секунди довший — і попередній перегляд перестає бути
 * переглядом. Тому clipPlan() вміщає титри й фінал У тривалість, а на
 * коротких кліпах ще й стискає їх: у пʼятисекундному ролику 4.2 с
 * титрів не лишили б часу на сам малюнок.
 *
 * ── ЧОМУ ЗАПИС ІДЕ В РЕАЛЬНОМУ ЧАСІ ──────────────────────────────
 * MediaRecorder ставить часові позначки за стінним годинником. Можна
 * подавати кадри вручну через track.requestFrame() швидше за реальний
 * час, але тоді у відео потрапить 300 кадрів за 2 секунди — тобто
 * 150 к/с замість потрібних 30. Тому 30-секундне відео записується
 * саме 30 секунд, і UI про це попереджає.
 *
 * ── i18n ──────────────────────────────────────────────────────────
 * Демо-збірка (test/build-export-demo.js) вбудовує цей файл як звичайний
 * скрипт, знімаючи лише `export ` ключові слова. Статичний import
 * зламав би ту збірку, тому використовуємо setTranslator(): battle.js
 * викликає його при старті, передаючи t із i18n.js. Якщо перекладач не
 * встановлено (демо-режим), label() повертає запасний рядок.
 */

// Демо-збірка вбудовує цей файл як звичайний скрипт, де модуля i18n немає,
// тому кожен підпис має запасний варіант.
let _t = null;

/** Встановлює функцію перекладу. Викликається з battle.js після імпорту i18n. */
export function setTranslator(fn) {
  _t = fn;
}

/**
 * Повертає перекладений рядок або fallback, якщо i18n не доступний
 * або ключ не знайдено.
 */
const label = (key, fallback, vars) => {
  if (!_t) return fallback;
  try {
    const s = _t(key, vars);
    return s === key ? fallback : s;
  } catch {
    return fallback;
  }
};

const EMPTY = -1;

const INTRO_MS = 1600;
const OUTRO_MS = 2600;
const FPS = 30;

/**
 * Стеля частки кліпу, яку можуть зайняти титри й фінал разом.
 * Без неї пʼятисекундний ролик складався б із самих титрів.
 */
const TITLES_MAX_SHARE = 0.4;

/** Дозволені тривалості. Один і той самий набір для плеєра та експорту. */
export const CLIP_DURATIONS = [5, 15, 30];
export const DEFAULT_CLIP_DURATION = 15;

/** Портрет під Reels/Stories. Ширина завжди виводиться з висоти. */
const ASPECT = 9 / 16;

// Палітра інтерфейсу відео — свідомо та сама, що в грі.
const V = {
  bg: '#0f0e17',
  panel: '#1a1928',
  border: '#2e2c45',
  empty: '#131222',
  white: '#f0eeff',
  dim: '#6f6b94',
  neutral: '#a8a4c8',
  accent: '#7c5cbf',
  teal: '#00c2a8',
  pink: '#e94560',
  gold: '#ffd700',
};

/** Порядок переваги: vp9 найкраще стискає, mp4 — найсумісніший з iOS. */
const CANDIDATE_TYPES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
];

export function isExportSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.MediaRecorder === 'function' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.captureStream === 'function' &&
    !!pickMimeType()
  );
}

function pickMimeType() {
  if (typeof window === 'undefined' || typeof window.MediaRecorder !== 'function') return null;
  for (const type of CANDIDATE_TYPES) {
    try {
      if (window.MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      /* деякі рушії кидають на невідомий тип */
    }
  }
  return null;
}

function extensionFor(mimeType) {
  return mimeType && mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
}

/** Приводить будь-яке число до дозволеної тривалості кліпу. */
export function normalizeDuration(value) {
  const n = Number(value);
  return CLIP_DURATIONS.includes(n) ? n : DEFAULT_CLIP_DURATION;
}

/**
 * Розкладка кліпу за обраною тривалістю. ЄДИНЕ джерело правди і для
 * запису, і для плеєра в грі — інакше «перегляд» показував би не те,
 * що потім завантажиться.
 *
 * @param {number} durationSec 5 / 15 / 30
 * @returns {{totalMs:number, introMs:number, buildMs:number, outroMs:number}}
 */
export function clipPlan(durationSec) {
  const totalMs = Math.max(3000, Math.round(normalizeDuration(durationSec) * 1000));
  const titles = INTRO_MS + OUTRO_MS;
  const squeeze = Math.min(1, (totalMs * TITLES_MAX_SHARE) / titles);
  const introMs = Math.round(INTRO_MS * squeeze);
  const outroMs = Math.round(OUTRO_MS * squeeze);
  return { totalMs, introMs, outroMs, buildMs: totalMs - introMs - outroMs };
}

/** Розміри кадру за бажаною висотою. Ширина — парна, кодеки не люблять непарну. */
export function frameSize(height = 1920) {
  const H = Math.max(640, Math.round(Number(height) || 1920));
  const W = Math.round((H * ASPECT) / 2) * 2;
  return { W, H };
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ КАДРІВ
// ══════════════════════════════════════════════════════════════

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawBackdrop(ctx, W, H) {
  ctx.fillStyle = V.bg;
  ctx.fillRect(0, 0, W, H);
  // Те саме мʼяке сяйво, що в інтерфейсі — щоб відео виглядало «своїм».
  // Радіуси міряються висотою: у портреті сяйво по ширині майже не видно.
  const g1 = ctx.createRadialGradient(W * 0.15, 0, 0, W * 0.15, 0, H * 0.6);
  g1.addColorStop(0, 'rgba(124,92,191,.22)');
  g1.addColorStop(1, 'rgba(124,92,191,0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);
  const g2 = ctx.createRadialGradient(W * 0.9, H, 0, W * 0.9, H, H * 0.55);
  g2.addColorStop(0, 'rgba(0,194,168,.16)');
  g2.addColorStop(1, 'rgba(0,194,168,0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);
}

/** Малює сітку пікселів у заданий прямокутник. */
function drawPixels(ctx, pixels, size, palette, box, { showEmpty = true } = {}) {
  const cell = Math.max(1, Math.floor(box.w / size));
  const drawn = cell * size;
  const ox = box.x + Math.floor((box.w - drawn) / 2);
  const oy = box.y + Math.floor((box.h - drawn) / 2);

  if (showEmpty) {
    ctx.fillStyle = V.empty;
    ctx.fillRect(ox, oy, drawn, drawn);
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const v = pixels[r * size + c];
      if (v === EMPTY || v == null) continue;
      ctx.fillStyle = palette[v] || '#888';
      ctx.fillRect(ox + c * cell, oy + r * cell, cell, cell);
    }
  }
  return { x: ox, y: oy, size: drawn, cell };
}

function drawFrameBox(ctx, rect, pad = 14) {
  ctx.strokeStyle = V.border;
  ctx.lineWidth = 2;
  roundRect(ctx, rect.x - pad, rect.y - pad, rect.size + pad * 2, rect.size + pad * 2, 12);
  ctx.stroke();
}

function textCenter(ctx, text, x, y, { font, color, maxWidth }) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (maxWidth) ctx.fillText(text, x, y, maxWidth);
  else ctx.fillText(text, x, y);
}

function textAt(ctx, text, x, y, { font, color, align = 'left', maxWidth }) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  if (maxWidth) ctx.fillText(text, x, y, maxWidth);
  else ctx.fillText(text, x, y);
}

// ══════════════════════════════════════════════════════════════
// ЗНАЧОК КЛАНУ В КАДРІ
//
// У шапці стоїть аватарка клану, а не емодзі: у стрічці ролик мусить
// упізнаватись за обличчям клану так само, як і в самій грі.
//
// Тут не можна скористатися хелпером із core.js: цей файл збирається
// в автономне демо (test/build-export-demo.js) простим зняттям слова
// `export`, і будь-який import ту збірку зламає. Тому детермінований
// відтінок повторено — так само, як він повторений у clans.js.
// ══════════════════════════════════════════════════════════════

/**
 * Стеля очікування картинки.
 *
 * Запис іде за стінним годинником, тож затримка тут — це не «трохи
 * довше», а зайві секунди в готовому файлі. Після стелі кадр малюється
 * заглушкою; якщо картинка дійде пізніше, її підхопить найближчий кадр.
 */
const AVATAR_TIMEOUT_MS = 2500;

/** url → Image (або null, якщо завантаження провалилось). */
const avatarCache = new Map();

/** FNV-1a по тегу — той самий відтінок, що на сервері й у DOM. */
function clanAccent(tag) {
  let h = 2166136261;
  const s = String(tag || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hsl(${Math.abs(h) % 360} 58% 46%)`;
}

/** Зводить клан до полів значка; працює й на подачі без поля avatar. */
function clanAvatarOf(clan) {
  const a = (clan && clan.avatar) || {};
  return {
    url: a.url || null,
    initials: String(a.initials || clan?.tag || '?').slice(0, 2),
    color: a.color || clan?.color || V.accent,
    accent: a.accent || clanAccent(clan?.tag),
  };
}

/** Картинка, готова до малювання просто зараз. Ніколи не чекає. */
function readyAvatar(url) {
  const img = url ? avatarCache.get(url) : null;
  return img && img.complete && img.naturalWidth > 0 ? img : null;
}

/**
 * Тягне аватарку клану в кеш ДО старту запису.
 *
 * Викликається з recordTimelapse і exportFinalFrame, щоб у циклі кадрів
 * не лишилось жодного мережевого очікування. Ніколи не відхиляється:
 * відсутня чи побита картинка — це просто заглушка в кадрі, а не
 * зламаний експорт.
 *
 * Картинка своя ж, same-origin, тому CORS тут не потрібен — і саме
 * тому полотно лишається «чистим» і captureStream() з нього працює.
 */
export function preloadClanAvatar(clan) {
  const url = clanAvatarOf(clan).url;
  if (!url || typeof Image !== 'function') return Promise.resolve(null);
  if (avatarCache.has(url)) return Promise.resolve(readyAvatar(url));

  const img = new Image();
  // Кладемо в кеш одразу: якщо байти дійдуть уже після стелі очікування,
  // наступний же кадр намалює картинку замість заглушки.
  avatarCache.set(url, img);

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(readyAvatar(url));
    };
    const timer = setTimeout(finish, AVATAR_TIMEOUT_MS);
    img.onload = () => { clearTimeout(timer); finish(); };
    img.onerror = () => {
      clearTimeout(timer);
      avatarCache.set(url, null);
      finish();
    };
    img.src = url;
  });
}

/**
 * Значок клану в полотні: картинка або заглушка з тегу на градієнті.
 * Те саме, що бачить гравець у грі, лише намалюване примітивами.
 */
function drawClanAvatar(ctx, clan, x, y, size) {
  const a = clanAvatarOf(clan);
  const r = Math.max(3, Math.round(size * 0.24));
  const img = readyAvatar(a.url);

  ctx.save();
  roundRect(ctx, x, y, size, size, r);
  ctx.clip();
  if (img) {
    // «cover»: беремо центральний квадрат, щоб не сплющити кадр.
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - side) / 2;
    const sy = (img.naturalHeight - side) / 2;
    ctx.drawImage(img, sx, sy, side, side, x, y, size, size);
  } else {
    // addColorStop кидається на кольорі, якого не зрозумів; заглушка
    // не варта того, щоб через неї впав увесь експорт.
    let fill = a.color;
    try {
      const g = ctx.createLinearGradient(x, y, x + size, y + size);
      g.addColorStop(0, a.color);
      g.addColorStop(1, a.accent);
      fill = g;
    } catch { /* лишається суцільний колір клану */ }
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, size, size);
    textCenter(ctx, a.initials, x + size / 2, y + size / 2 + size * 0.02, {
      font: `900 ${Math.round(size * 0.42)}px Unbounded, sans-serif`,
      color: '#fff',
      maxWidth: size * 0.8,
    });
  }
  ctx.restore();

  // Рамка кольором клану: відділяє значок від темного тла й лишає
  // клан упізнаваним навіть тоді, коли сама картинка темна.
  const lw = Math.max(1.5, size * 0.045);
  ctx.save();
  ctx.strokeStyle = a.color;
  ctx.lineWidth = lw;
  roundRect(ctx, x + lw / 2, y + lw / 2, size - lw, size - lw, r);
  ctx.stroke();
  ctx.restore();
}

function clanNameOf(data) {
  return data.clan?.name || label('exportv.draw.clanFallback', 'Клан');
}

/**
 * Шапка кадру: клан і що саме малюємо. Однакова в титрах, побудові й
 * фіналі — сталий верх тримає кадр складеним, коли центр змінюється.
 */
function drawHeader(ctx, W, H, data) {
  const pad = Math.round(W * 0.075);

  // Значок і назва йдуть однією центрованою групою: ширину назви
  // міряємо заздалегідь, інакше пара «картинка + текст» з'їхала б із
  // центру рівно на пів значка.
  const cy = H * 0.058;
  const badge = Math.round(W * 0.062);
  const gap = Math.round(W * 0.022);
  const nameFont = `900 ${Math.round(W * 0.052)}px Unbounded, sans-serif`;
  const maxName = W - pad * 2 - badge - gap;

  ctx.font = nameFont;
  const name = clanNameOf(data);
  const nameW = Math.min(ctx.measureText(name).width, maxName);
  const x = Math.round((W - (badge + gap + nameW)) / 2);

  drawClanAvatar(ctx, data.clan, x, Math.round(cy - badge / 2), badge);
  textAt(ctx, name, x + badge + gap, cy, {
    font: nameFont,
    color: V.white,
    align: 'left',
    maxWidth: maxName,
  });

  const sub = [data.targetName, data.periodLabel, data.periodKey].filter(Boolean).join(' · ');
  textCenter(ctx, sub, W / 2, H * 0.096, {
    font: `500 ${Math.round(W * 0.026)}px Inter, sans-serif`,
    color: V.dim,
    maxWidth: W - pad * 2,
  });
}

/** Полотно завжди в одному місці кадру — щоб склейки сцен не смикались. */
function artBox(W, H) {
  const pad = Math.round(W * 0.075);
  const side = Math.min(W - pad * 2, Math.round(H * 0.45));
  return { x: Math.round((W - side) / 2), y: Math.round(H * 0.215), w: side, h: side };
}

/** Ряд карток «підпис + число». Спільний для титрів і фіналу. */
function drawStatCards(ctx, W, cells, y, height) {
  const gap = Math.round(W * 0.032);
  const pad = Math.round(W * 0.075);
  const cardW = Math.floor((W - pad * 2 - gap * (cells.length - 1)) / cells.length);
  let x = Math.round((W - (cardW * cells.length + gap * (cells.length - 1))) / 2);

  for (const [text, value, color] of cells) {
    ctx.fillStyle = V.panel;
    roundRect(ctx, x, y, cardW, height, 14);
    ctx.fill();
    ctx.strokeStyle = V.border;
    ctx.lineWidth = 1.5;
    roundRect(ctx, x, y, cardW, height, 14);
    ctx.stroke();
    textCenter(ctx, text, x + cardW / 2, y + height * 0.3, {
      font: `600 ${Math.round(W * 0.021)}px Inter, sans-serif`,
      color: V.dim,
      maxWidth: cardW - 16,
    });
    textCenter(ctx, value, x + cardW / 2, y + height * 0.67, {
      font: `900 ${Math.round(W * 0.05)}px Unbounded, sans-serif`,
      color,
      maxWidth: cardW - 16,
    });
    x += cardW + gap;
  }
  return y + height;
}

/** Ватермарка — щоб відео лишалося впізнаваним після переслань. */
function drawWatermark(ctx, W, H) {
  ctx.save();
  ctx.globalAlpha = 0.75;
  textCenter(ctx, label('exportv.draw.watermark', 'ПЛОЩА · PIXEL ART BATTLE'), W / 2, H - Math.round(H * 0.030), {
    font: `600 ${Math.round(W * 0.026)}px Unbounded, Inter, sans-serif`,
    color: V.dim,
  });
  ctx.restore();
}

// ══════════════════════════════════════════════════════════════
// СЦЕНИ
// ══════════════════════════════════════════════════════════════

function drawIntro(ctx, W, H, data, t) {
  drawBackdrop(ctx, W, H);
  // Плавна поява: різкий старт виглядає як збій кодека.
  const fade = Math.min(1, t / 400);
  const rise = (1 - Math.min(1, t / 600)) * H * 0.012;
  ctx.save();
  ctx.globalAlpha = fade;
  ctx.translate(0, rise);

  textCenter(ctx, label('exportv.draw.battleTitle', 'PIXEL ART BATTLE'), W / 2, H * 0.024, {
    font: `900 ${Math.round(W * 0.03)}px Unbounded, sans-serif`,
    color: V.teal,
  });
  drawHeader(ctx, W, H, data);
  if (data.clan?.tag) {
    textCenter(ctx, `[${data.clan.tag}]`, W / 2, H * 0.135, {
      font: `700 ${Math.round(W * 0.03)}px Unbounded, sans-serif`,
      color: data.clan.color || V.accent,
    });
  }

  // Ціль стоїть РІВНО там, де потім зʼявиться полотно: на склейці
  // оригінал ніби розчиняється в порожньому полі, а не стрибає.
  const box = artBox(W, H);
  const hasTarget = Array.isArray(data.targetPixels) && data.targetPixels.length;
  ctx.save();
  ctx.globalAlpha = fade * 0.62;
  const rect = hasTarget
    ? drawPixels(ctx, data.targetPixels, data.size, data.palette, box)
    : drawPixels(ctx, [], data.size, data.palette, box);
  ctx.restore();
  drawFrameBox(ctx, rect, Math.round(W * 0.014));
  textCenter(ctx, label('exportv.draw.goal', 'ЦІЛЬ'), W / 2, rect.y + rect.size + Math.round(H * 0.042), {
    font: `700 ${Math.round(W * 0.024)}px Unbounded, sans-serif`,
    color: V.dim,
  });

  drawStatCards(
    ctx,
    W,
    [
      [label('exportv.draw.contributors', 'УЧАСНИКІВ'), String((data.contributors || []).length), V.white],
      [label('exportv.draw.strokes', 'МАЗКІВ'), String((data.log || []).length), V.white],
    ],
    Math.round(rect.y + rect.size + H * 0.072),
    Math.round(H * 0.085)
  );

  ctx.restore();
  drawWatermark(ctx, W, H);
}

/**
 * Побудова малюнка. Верхня зона — клан і скільки вже відтворено,
 * нижня — живий список тих, хто малює. Обидві зони існують саме тому,
 * що портрет лишає навколо квадратного полотна багато місця.
 */
function drawBuild(ctx, W, H, data, progress, canvasPixels, appliedStrokes, live = null) {
  drawBackdrop(ctx, W, H);
  const pad = Math.round(W * 0.075);
  drawHeader(ctx, W, H, data);

  // ── Відтворено: точність, якщо є з чим порівнювати, інакше час кліпу.
  const share = live && Number.isFinite(live.accuracy) ? live.accuracy : progress;
  const capY = Math.round(H * 0.142);
  textAt(ctx, label('exportv.build.reproduced', 'ВІДТВОРЕНО'), pad, capY, {
    font: `600 ${Math.round(W * 0.022)}px Inter, sans-serif`,
    color: V.dim,
  });
  textAt(ctx, `${Math.round(share * 100)}%`, W - pad, capY, {
    font: `900 ${Math.round(W * 0.032)}px Unbounded, sans-serif`,
    color: share >= 1 ? V.gold : V.teal,
    align: 'right',
  });

  const barY = Math.round(H * 0.166);
  const barH = Math.round(H * 0.008);
  const barW = W - pad * 2;
  ctx.fillStyle = V.panel;
  roundRect(ctx, pad, barY, barW, barH, barH / 2);
  ctx.fill();
  const grad = ctx.createLinearGradient(pad, 0, pad + barW, 0);
  grad.addColorStop(0, V.accent);
  grad.addColorStop(1, V.teal);
  ctx.fillStyle = grad;
  roundRect(ctx, pad, barY, Math.max(barH, barW * Math.min(1, share)), barH, barH / 2);
  ctx.fill();

  const rect = drawPixels(ctx, canvasPixels, data.size, data.palette, artBox(W, H));
  drawFrameBox(ctx, rect, Math.round(W * 0.014));

  // ── Нижня зона: хто малює просто зараз.
  let y = rect.y + rect.size + Math.round(H * 0.052);
  textAt(ctx, label('exportv.build.whoPaints', 'ХТО МАЛЮЄ'), pad, y, {
    font: `600 ${Math.round(W * 0.022)}px Inter, sans-serif`,
    color: V.dim,
  });
  textAt(ctx, label('exportv.build.strokeCount', `${appliedStrokes} мазків`, { count: appliedStrokes }), W - pad, y, {
    font: `700 ${Math.round(W * 0.026)}px Unbounded, sans-serif`,
    color: V.neutral,
    align: 'right',
  });

  const rows = live?.top || [];
  const rowH = Math.round(H * 0.05);
  const rowGap = Math.round(H * 0.012);
  y += Math.round(H * 0.038);
  for (const row of rows.slice(0, 3)) {
    ctx.fillStyle = V.panel;
    roundRect(ctx, pad, y, W - pad * 2, rowH, 12);
    ctx.fill();
    textAt(ctx, row.name, pad + Math.round(W * 0.035), y + rowH / 2, {
      font: `600 ${Math.round(W * 0.028)}px Inter, sans-serif`,
      color: V.white,
      maxWidth: W - pad * 2 - Math.round(W * 0.22),
    });
    textAt(ctx, String(row.strokes), W - pad - Math.round(W * 0.035), y + rowH / 2, {
      font: `900 ${Math.round(W * 0.028)}px Unbounded, sans-serif`,
      color: V.teal,
      align: 'right',
    });
    y += rowH + rowGap;
  }

  drawWatermark(ctx, W, H);
}

/**
 * Фінал: оригінал і копія ОДИН ПІД ОДНИМ. У портреті поруч вони
 * стиснулися б удвічі — а це саме той кадр, задля якого відео й пишуть.
 */
function drawOutro(ctx, W, H, data, canvasPixels, t) {
  drawBackdrop(ctx, W, H);
  const fade = Math.min(1, t / 350);
  const pad = Math.round(W * 0.075);

  ctx.save();
  ctx.globalAlpha = fade;
  drawHeader(ctx, W, H, data);

  const hasTarget = Array.isArray(data.targetPixels) && data.targetPixels.length;
  const blockTop = Math.round(H * 0.135);
  const blockBottom = Math.round(H * 0.775);
  const capH = Math.round(H * 0.028);
  const gap = Math.round(H * 0.018);

  if (hasTarget) {
    const side = Math.min(W - pad * 2, Math.floor((blockBottom - blockTop - capH * 2 - gap) / 2));
    const topY = blockTop + capH;
    const botY = topY + side + gap + capH;

    const orig = drawPixels(ctx, data.targetPixels, data.size, data.palette, { x: (W - side) / 2, y: topY, w: side, h: side });
    const mine = drawPixels(ctx, canvasPixels, data.size, data.palette, { x: (W - side) / 2, y: botY, w: side, h: side });
    drawFrameBox(ctx, orig, Math.round(W * 0.012));
    drawFrameBox(ctx, mine, Math.round(W * 0.012));
    textCenter(ctx, label('exportv.draw.original', 'ОРИГІНАЛ'), W / 2, blockTop + capH * 0.3, {
      font: `700 ${Math.round(W * 0.024)}px Unbounded, sans-serif`,
      color: V.dim,
    });
    textCenter(ctx, label('exportv.draw.ourResult', 'НАШ РЕЗУЛЬТАТ'), W / 2, topY + side + gap + capH * 0.3, {
      font: `700 ${Math.round(W * 0.024)}px Unbounded, sans-serif`,
      color: V.teal,
    });
  } else {
    const side = Math.min(W - pad * 2, Math.round(H * 0.45));
    const rect = drawPixels(ctx, canvasPixels, data.size, data.palette, {
      x: (W - side) / 2,
      y: Math.round((blockTop + blockBottom - side) / 2),
      w: side,
      h: side,
    });
    drawFrameBox(ctx, rect, Math.round(W * 0.014));
  }

  // Підсумкові цифри — те, чим хочеться похвалитися.
  const stats = data.finalStats || {};
  const accuracy = Math.round((stats.accuracy || 0) * 100);
  drawStatCards(
    ctx,
    W,
    [
      [label('exportv.draw.accuracy', 'ТОЧНІСТЬ'), `${accuracy}%`, accuracy >= 100 ? V.gold : V.teal],
      [label('exportv.draw.strokes', 'МАЗКІВ'), String((data.log || []).length), V.white],
      [label('exportv.draw.contributors', 'УЧАСНИКІВ'), String((data.contributors || []).length), V.white],
    ],
    Math.round(H * 0.80),
    Math.round(H * 0.075)
  );

  if (accuracy >= 100) {
    textCenter(ctx, label('exportv.draw.perfect', '🏆 ВІДТВОРЕНО ПОВНІСТЮ'), W / 2, H * 0.912, {
      font: `900 ${Math.round(W * 0.03)}px Unbounded, sans-serif`,
      color: V.gold,
    });
  }

  ctx.restore();
  drawWatermark(ctx, W, H);
}

// ══════════════════════════════════════════════════════════════
// ЖУРНАЛ → ПОЛОТНО
// ══════════════════════════════════════════════════════════════

/** Накладає один запис журналу на полотно. */
function applyStroke(pixels, size, s) {
  for (let dr = 0; dr < s.h; dr++) {
    for (let dc = 0; dc < s.w; dc++) {
      const rr = s.r + dr;
      const cc = s.c + dc;
      if (rr >= size || cc >= size) continue;
      pixels[rr * size + cc] = s.ci;
    }
  }
}

/** Частка відтворених клітинок цілі. null, якщо цілі немає з чим порівняти. */
function accuracyOf(pixels, targetPixels) {
  if (!Array.isArray(targetPixels) || !targetPixels.length) return null;
  let correct = 0;
  let total = 0;
  for (let i = 0; i < targetPixels.length; i++) {
    if (targetPixels[i] === EMPTY) continue;
    total++;
    if (pixels[i] === targetPixels[i]) correct++;
  }
  return total ? correct / total : 0;
}

/** Трійка найактивніших на цю мить побудови. */
function topPainters(strokesBy, names) {
  return [...strokesBy.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id, strokes]) => ({ name: names.get(id) || id || '—', strokes }));
}

// ══════════════════════════════════════════════════════════════
// ЗАПИС
// ══════════════════════════════════════════════════════════════

/**
 * Записує таймлапс у відеофайл 9:16.
 *
 * @param {object} opts
 * @param {object} opts.data        відповідь /api/battle/timelapse
 * @param {number} opts.durationSec ПОВНА тривалість файлу (5/15/30), титри всередині
 * @param {number} opts.height      висота кадру: 1920 (1080×1920) або 1280 (720×1280)
 * @param {Function} opts.onProgress (phase, phaseProgress01, clipProgress01) => void
 * @returns {Promise<{blob:Blob, mimeType:string, extension:string, durationMs:number}>}
 */
export async function recordTimelapse({ data, durationSec = DEFAULT_CLIP_DURATION, height = 1920, onProgress }) {
  const mimeType = pickMimeType();
  if (!mimeType) throw new Error(label('exportv.error.noMimeType', 'Браузер не підтримує запис відео з полотна'));
  if (!data || !Array.isArray(data.log)) throw new Error(label('exportv.error.noData', 'Немає даних таймлапсу'));

  // Без цього перший кадр може вийти системним шрифтом.
  if (document.fonts?.ready) {
    try { await document.fonts.ready; } catch { /* не критично */ }
  }
  // Аватарку клану тягнемо ДО старту запису — у циклі кадрів чекати на
  // мережу не можна, там кожна затримка йде прямо у хронометраж файлу.
  await preloadClanAvatar(data.clan);

  const { W, H } = frameSize(height);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  // Полотно має бути в документі, інакше частина рушіїв не віддає потік.
  canvas.style.cssText = 'position:fixed;left:-99999px;top:0;pointer-events:none;';
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  const plan = clipPlan(durationSec);
  const logSpan = Math.max(1, data.log.length ? data.log[data.log.length - 1].t : 1);

  const pixels = new Int16Array(data.size * data.size).fill(EMPTY);
  const names = new Map((data.contributors || []).map((c) => [c.id, c.name]));
  const strokesBy = new Map();
  let cursor = 0;
  let live = { accuracy: accuracyOf(pixels, data.targetPixels), top: [] };

  // Перший кадр малюємо ДО старту запису: інакше на початку буває
  // порожній чорний кадр.
  drawIntro(ctx, W, H, data, 0);

  const stream = canvas.captureStream(FPS);
  const chunks = [];
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: H >= 1920 ? 8_000_000 : 4_500_000,
  });
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };

  const finished = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = (e) => reject(e.error || new Error(label('exportv.error.recordError', 'Помилка запису')));
  });

  recorder.start();
  const started = performance.now();

  await new Promise((resolve) => {
    let raf = 0;
    const step = () => {
      const now = performance.now();
      const elapsed = now - started;
      const clipProgress = Math.min(1, elapsed / plan.totalMs);

      if (elapsed < plan.introMs) {
        drawIntro(ctx, W, H, data, elapsed);
        onProgress?.('intro', elapsed / plan.introMs, clipProgress);
      } else if (elapsed < plan.introMs + plan.buildMs) {
        const p = (elapsed - plan.introMs) / plan.buildMs;
        // Стискаємо реальний час події у тривалість кліпу.
        const targetLogT = p * logSpan;
        let advanced = false;
        while (cursor < data.log.length && data.log[cursor].t <= targetLogT) {
          const s = data.log[cursor++];
          applyStroke(pixels, data.size, s);
          strokesBy.set(s.p, (strokesBy.get(s.p) || 0) + 1);
          advanced = true;
        }
        // Точність і склад лідерів міняються лише з новим мазком —
        // перераховувати їх на кожен кадр немає сенсу.
        if (advanced) live = { accuracy: accuracyOf(pixels, data.targetPixels), top: topPainters(strokesBy, names) };
        drawBuild(ctx, W, H, data, p, pixels, cursor, live);
        onProgress?.('build', p, clipProgress);
      } else {
        // Догортаємо залишок журналу, щоб фінал точно був повним.
        while (cursor < data.log.length) applyStroke(pixels, data.size, data.log[cursor++]);
        const t = elapsed - plan.introMs - plan.buildMs;
        drawOutro(ctx, W, H, data, pixels, t);
        onProgress?.('outro', Math.min(1, t / plan.outroMs), clipProgress);
      }

      if (elapsed >= plan.totalMs) {
        cancelAnimationFrame(raf);
        resolve();
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });

  // Просимо останній фрагмент і зупиняємо запис.
  if (recorder.state !== 'inactive') {
    recorder.requestData?.();
    recorder.stop();
  }
  await finished;
  stream.getTracks().forEach((t) => t.stop());
  canvas.remove();

  const blob = new Blob(chunks, { type: mimeType });
  if (!blob.size) throw new Error(label('exportv.error.emptyFile', 'Порожній файл — запис не вдався'));

  return { blob, mimeType, extension: extensionFor(mimeType), durationMs: plan.totalMs };
}

/** Зберігає blob на диск користувача. */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Даємо браузеру дочитати потік, перш ніж відкликати посилання.
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}

/**
 * Резервний шлях для рушіїв без MediaRecorder: PNG з фінальним кадром.
 * Гірше за відео, але поділитися все одно є чим. Формат той самий 9:16 —
 * інакше картинка й ролик виглядали б як із різних ігор.
 */
export async function exportFinalFrame({ data, height = 1920 }) {
  const { W, H } = frameSize(height);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const pixels = new Int16Array(data.size * data.size).fill(EMPTY);
  for (const s of data.log) applyStroke(pixels, data.size, s);
  if (document.fonts?.ready) {
    try { await document.fonts.ready; } catch { /* не критично */ }
  }
  // Тут поспішати нікуди, але кадр один — тож картинка має встигнути.
  await preloadClanAvatar(data.clan);
  drawOutro(ctx, W, H, data, pixels, OUTRO_MS);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(label('exportv.error.noImage', 'Не вдалося створити зображення'));
  return { blob, mimeType: 'image/png', extension: 'png' };
}

/** Безпечне ім'я файлу з тегу клану й події. */
export function suggestFilename(data, extension) {
  const tag = data?.clan?.tag ? data.clan.tag : 'clan';
  const key = (data?.periodKey || data?.eventId || 'event').replace(/[^\w-]/g, '-');
  // Друга фігура — окремий файл: інакше вона мовчки затирала б основну.
  const stage = Number(data?.stage) === 2 ? '-bonus' : '';
  return `plosha-${tag}-${key}${stage}.${extension}`.toLowerCase();
}
