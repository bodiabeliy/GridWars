/**
 * ЕКСПОРТ ТАЙМЛАПСУ У ВІДЕО.
 *
 * Задача: перетворити журнал мазків клану на готовий до поширення файл.
 * Відтворення в canvas усередині сторінки ніхто не понесе в соцмережі —
 * потрібен саме файл.
 *
 * ── ЯК ЦЕ ПРАЦЮЄ ─────────────────────────────────────────────────
 * canvas.captureStream() + MediaRecorder — усе в браузері, без сервера
 * й без ffmpeg. Малюємо кадри у власне полотно (1:1, бо pixel-art
 * квадратний і такий формат найкраще заходить у соцмережах), а потік
 * із нього пишемо в WebM або MP4 — залежно від того, що вміє браузер.
 *
 * ── ЧОМУ ЗАПИС ІДЕ В РЕАЛЬНОМУ ЧАСІ ──────────────────────────────
 * MediaRecorder ставить часові позначки за стінним годинником. Можна
 * подавати кадри вручну через track.requestFrame() швидше за реальний
 * час, але тоді у відео потрапить 300 кадрів за 2 секунди — тобто
 * 150 к/с замість потрібних 30. Тому 20-секундне відео записується
 * саме 20 секунд, і UI про це попереджає.
 *
 * Структура кліпу:
 *   титри (1.6 с) → побудова малюнка (обрана тривалість) → фінал (2.6 с)
 * Фінал показує оригінал і копію поруч — саме той кадр, який хочеться
 * переслати друзям.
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
  const g1 = ctx.createRadialGradient(W * 0.15, 0, 0, W * 0.15, 0, W * 0.9);
  g1.addColorStop(0, 'rgba(124,92,191,.20)');
  g1.addColorStop(1, 'rgba(124,92,191,0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);
  const g2 = ctx.createRadialGradient(W * 0.9, H, 0, W * 0.9, H, W * 0.8);
  g2.addColorStop(0, 'rgba(0,194,168,.14)');
  g2.addColorStop(1, 'rgba(0,194,168,0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);
}

/** Малює сітку пікселів у заданий прямокутник. */
function drawPixels(ctx, pixels, size, palette, box, { showEmpty = true } = {}) {
  const cell = Math.floor(box.w / size);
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

/** Ватермарка — щоб відео лишалося впізнаваним після переслань. */
function drawWatermark(ctx, W, H) {
  ctx.save();
  ctx.globalAlpha = 0.75;
  textCenter(ctx, label('exportv.draw.watermark', 'ПЛОЩА · PIXEL ART BATTLE'), W / 2, H - Math.round(H * 0.032), {
    font: `600 ${Math.round(W * 0.021)}px Unbounded, Inter, sans-serif`,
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
  const rise = (1 - Math.min(1, t / 600)) * H * 0.02;
  ctx.save();
  ctx.globalAlpha = fade;
  ctx.translate(0, rise);

  const clanLine = data.clan
    ? `${data.clan.emoji} ${data.clan.name}`
    : label('exportv.draw.clanFallback', 'Клан');
  const tag = data.clan ? `[${data.clan.tag}]` : '';

  textCenter(ctx, label('exportv.draw.battleTitle', 'PIXEL ART BATTLE'), W / 2, H * 0.34, {
    font: `900 ${Math.round(W * 0.038)}px Unbounded, sans-serif`,
    color: V.teal,
  });
  textCenter(ctx, clanLine, W / 2, H * 0.45, {
    font: `900 ${Math.round(W * 0.062)}px Unbounded, sans-serif`,
    color: V.white,
    maxWidth: W * 0.86,
  });
  if (tag) {
    textCenter(ctx, tag, W / 2, H * 0.525, {
      font: `700 ${Math.round(W * 0.032)}px Unbounded, sans-serif`,
      color: data.clan?.color || V.accent,
    });
  }
  textCenter(ctx, data.targetName || '', W / 2, H * 0.61, {
    font: `500 ${Math.round(W * 0.028)}px Inter, sans-serif`,
    color: V.neutral,
    maxWidth: W * 0.8,
  });
  const period = [data.periodLabel, data.periodKey].filter(Boolean).join(' · ');
  if (period) {
    textCenter(ctx, period, W / 2, H * 0.67, {
      font: `500 ${Math.round(W * 0.022)}px Inter, sans-serif`,
      color: V.dim,
    });
  }
  ctx.restore();
  drawWatermark(ctx, W, H);
}

function drawBuild(ctx, W, H, data, progress, canvasPixels, appliedStrokes) {
  drawBackdrop(ctx, W, H);

  const boxSize = Math.round(W * 0.7);
  const box = { x: (W - boxSize) / 2, y: Math.round(H * 0.17), w: boxSize, h: boxSize };
  const rect = drawPixels(ctx, canvasPixels, data.size, data.palette, box);
  drawFrameBox(ctx, rect);

  // Заголовок
  const clanLine = data.clan
    ? `${data.clan.emoji} ${data.clan.name}`
    : label('exportv.draw.clanFallback', 'Клан');
  textCenter(ctx, clanLine, W / 2, H * 0.085, {
    font: `900 ${Math.round(W * 0.036)}px Unbounded, sans-serif`,
    color: V.white,
    maxWidth: W * 0.86,
  });
  textCenter(ctx, data.targetName || '', W / 2, H * 0.128, {
    font: `500 ${Math.round(W * 0.022)}px Inter, sans-serif`,
    color: V.dim,
    maxWidth: W * 0.8,
  });

  // Смуга прогресу побудови
  const barW = Math.round(W * 0.7);
  const barX = (W - barW) / 2;
  const barY = Math.round(H * 0.905);
  const barH = Math.round(H * 0.012);
  ctx.fillStyle = V.panel;
  roundRect(ctx, barX, barY, barW, barH, barH / 2);
  ctx.fill();
  const grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
  grad.addColorStop(0, V.accent);
  grad.addColorStop(1, V.teal);
  ctx.fillStyle = grad;
  roundRect(ctx, barX, barY, Math.max(barH, barW * progress), barH, barH / 2);
  ctx.fill();

  textCenter(ctx, label('exportv.build.strokeCount', `${appliedStrokes} мазків`, { count: appliedStrokes }), W / 2, H * 0.867, {
    font: `700 ${Math.round(W * 0.024)}px Unbounded, sans-serif`,
    color: V.neutral,
  });

  drawWatermark(ctx, W, H);
}

function drawOutro(ctx, W, H, data, canvasPixels, t) {
  drawBackdrop(ctx, W, H);
  const fade = Math.min(1, t / 350);

  const hasTarget = Array.isArray(data.targetPixels) && data.targetPixels.length;
  const pairW = Math.round(W * (hasTarget ? 0.4 : 0.66));
  const gap = Math.round(W * 0.045);
  const top = Math.round(H * 0.235);

  ctx.save();
  ctx.globalAlpha = fade;

  if (hasTarget) {
    const leftBox = { x: (W - (pairW * 2 + gap)) / 2, y: top, w: pairW, h: pairW };
    const rightBox = { x: leftBox.x + pairW + gap, y: top, w: pairW, h: pairW };
    const l = drawPixels(ctx, data.targetPixels, data.size, data.palette, leftBox);
    const r = drawPixels(ctx, canvasPixels, data.size, data.palette, rightBox);
    drawFrameBox(ctx, l, 10);
    drawFrameBox(ctx, r, 10);
    textCenter(ctx, label('exportv.draw.original', 'ОРИГІНАЛ'), l.x + l.size / 2, top - Math.round(H * 0.038), {
      font: `700 ${Math.round(W * 0.02)}px Unbounded, sans-serif`,
      color: V.dim,
    });
    textCenter(ctx, label('exportv.draw.ourResult', 'НАШ РЕЗУЛЬТАТ'), r.x + r.size / 2, top - Math.round(H * 0.038), {
      font: `700 ${Math.round(W * 0.02)}px Unbounded, sans-serif`,
      color: V.teal,
    });
  } else {
    const box = { x: (W - pairW) / 2, y: top, w: pairW, h: pairW };
    const rect = drawPixels(ctx, canvasPixels, data.size, data.palette, box);
    drawFrameBox(ctx, rect);
  }

  const clanLine = data.clan
    ? `${data.clan.emoji} ${data.clan.name}`
    : label('exportv.draw.clanFallback', 'Клан');
  textCenter(ctx, clanLine, W / 2, H * 0.115, {
    font: `900 ${Math.round(W * 0.042)}px Unbounded, sans-serif`,
    color: V.white,
    maxWidth: W * 0.86,
  });

  // Підсумкові цифри — те, чим хочеться похвалитися.
  const stats = data.finalStats || {};
  const accuracy = Math.round((stats.accuracy || 0) * 100);
  const cells = [
    [label('exportv.draw.accuracy', 'ТОЧНІСТЬ'), `${accuracy}%`, accuracy >= 100 ? V.gold : V.teal],
    [label('exportv.draw.strokes', 'МАЗКІВ'), String((data.log || []).length), V.white],
    [label('exportv.draw.contributors', 'УЧАСНИКІВ'), String((data.contributors || []).length), V.white],
  ];
  const cw = Math.round(W * 0.26);
  const chH = Math.round(H * 0.105);
  const totalW = cw * cells.length + gap * (cells.length - 1);
  let cx = (W - totalW) / 2;
  const cy = Math.round(H * 0.735);
  for (const [lbl, value, color] of cells) {
    ctx.fillStyle = V.panel;
    roundRect(ctx, cx, cy, cw, chH, 12);
    ctx.fill();
    ctx.strokeStyle = V.border;
    ctx.lineWidth = 1.5;
    roundRect(ctx, cx, cy, cw, chH, 12);
    ctx.stroke();
    textCenter(ctx, lbl, cx + cw / 2, cy + chH * 0.3, {
      font: `600 ${Math.round(W * 0.0165)}px Inter, sans-serif`,
      color: V.dim,
    });
    textCenter(ctx, value, cx + cw / 2, cy + chH * 0.66, {
      font: `900 ${Math.round(W * 0.036)}px Unbounded, sans-serif`,
      color,
    });
    cx += cw + gap;
  }

  if (accuracy >= 100) {
    textCenter(ctx, label('exportv.draw.perfect', '🏆 ВІДТВОРЕНО ПОВНІСТЮ'), W / 2, H * 0.877, {
      font: `900 ${Math.round(W * 0.026)}px Unbounded, sans-serif`,
      color: V.gold,
    });
  }

  ctx.restore();
  drawWatermark(ctx, W, H);
}

// ══════════════════════════════════════════════════════════════
// ЗАПИС
// ══════════════════════════════════════════════════════════════

/**
 * Записує таймлапс у відеофайл.
 *
 * @param {object} opts
 * @param {object} opts.data        відповідь /api/battle/timelapse
 * @param {number} opts.durationSec тривалість фази побудови
 * @param {number} opts.resolution  сторона кадру в пікселях (квадрат)
 * @param {Function} opts.onProgress (phase, progress01) => void
 * @returns {Promise<{blob:Blob, mimeType:string, extension:string, durationMs:number}>}
 */
export async function recordTimelapse({ data, durationSec = 20, resolution = 1080, onProgress }) {
  const mimeType = pickMimeType();
  if (!mimeType) throw new Error(label('exportv.error.noMimeType', 'Браузер не підтримує запис відео з полотна'));
  if (!data || !Array.isArray(data.log)) throw new Error(label('exportv.error.noData', 'Немає даних таймлапсу'));

  // Без цього перший кадр може вийти системним шрифтом.
  if (document.fonts?.ready) {
    try { await document.fonts.ready; } catch { /* не критично */ }
  }

  const W = resolution;
  const H = resolution;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  // Полотно має бути в документі, інакше частина рушіїв не віддає потік.
  canvas.style.cssText = 'position:fixed;left:-99999px;top:0;pointer-events:none;';
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  const buildMs = Math.max(3000, durationSec * 1000);
  const totalMs = INTRO_MS + buildMs + OUTRO_MS;
  const logSpan = Math.max(1, data.log.length ? data.log[data.log.length - 1].t : 1);

  const pixels = new Int16Array(data.size * data.size).fill(EMPTY);
  let cursor = 0;

  // Перший кадр малюємо ДО старту запису: інакше на початку буває
  // порожній чорний кадр.
  drawIntro(ctx, W, H, data, 0);

  const stream = canvas.captureStream(FPS);
  const chunks = [];
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: resolution >= 1080 ? 8_000_000 : 4_000_000,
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

      if (elapsed < INTRO_MS) {
        drawIntro(ctx, W, H, data, elapsed);
        onProgress?.('intro', elapsed / INTRO_MS);
      } else if (elapsed < INTRO_MS + buildMs) {
        const p = (elapsed - INTRO_MS) / buildMs;
        // Стискаємо реальний час події у тривалість кліпу.
        const targetLogT = p * logSpan;
        while (cursor < data.log.length && data.log[cursor].t <= targetLogT) {
          const s = data.log[cursor++];
          for (let dr = 0; dr < s.h; dr++) {
            for (let dc = 0; dc < s.w; dc++) {
              const rr = s.r + dr;
              const cc = s.c + dc;
              if (rr >= data.size || cc >= data.size) continue;
              pixels[rr * data.size + cc] = s.ci;
            }
          }
        }
        drawBuild(ctx, W, H, data, p, pixels, cursor);
        onProgress?.('build', p);
      } else {
        // Догортаємо залишок журналу, щоб фінал точно був повним.
        while (cursor < data.log.length) {
          const s = data.log[cursor++];
          for (let dr = 0; dr < s.h; dr++) {
            for (let dc = 0; dc < s.w; dc++) {
              const rr = s.r + dr;
              const cc = s.c + dc;
              if (rr >= data.size || cc >= data.size) continue;
              pixels[rr * data.size + cc] = s.ci;
            }
          }
        }
        const t = elapsed - INTRO_MS - buildMs;
        drawOutro(ctx, W, H, data, pixels, t);
        onProgress?.('outro', Math.min(1, t / OUTRO_MS));
      }

      if (elapsed >= totalMs) {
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

  return { blob, mimeType, extension: extensionFor(mimeType), durationMs: totalMs };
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
 * Гірше за відео, але поділитися все одно є чим.
 */
export async function exportFinalFrame({ data, resolution = 1080 }) {
  const canvas = document.createElement('canvas');
  canvas.width = resolution;
  canvas.height = resolution;
  const ctx = canvas.getContext('2d');

  const pixels = new Int16Array(data.size * data.size).fill(EMPTY);
  for (const s of data.log) {
    for (let dr = 0; dr < s.h; dr++) {
      for (let dc = 0; dc < s.w; dc++) {
        const rr = s.r + dr;
        const cc = s.c + dc;
        if (rr >= data.size || cc >= data.size) continue;
        pixels[rr * data.size + cc] = s.ci;
      }
    }
  }
  if (document.fonts?.ready) {
    try { await document.fonts.ready; } catch { /* не критично */ }
  }
  drawOutro(ctx, resolution, resolution, data, pixels, OUTRO_MS);

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(label('exportv.error.noImage', 'Не вдалося створити зображення'));
  return { blob, mimeType: 'image/png', extension: 'png' };
}

/** Безпечне ім'я файлу з тегу клану й події. */
export function suggestFilename(data, extension) {
  const tag = data?.clan?.tag ? data.clan.tag : 'clan';
  const key = (data?.periodKey || data?.eventId || 'event').replace(/[^\w-]/g, '-');
  return `plosha-${tag}-${key}.${extension}`.toLowerCase();
}
