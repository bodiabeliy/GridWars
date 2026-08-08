/**
 * Pixel Art Battle — клієнтський екран.
 * Клановий режим відтворення pixel-art: кубики, прямокутник, малювання.
 * Окремий екран таймлапсу для перегляду роботи клану у прискоренні.
 */

import { t } from './i18n.js';
import {
  state, api, onScreen, show,
  connectSocket, wsSend, onSocketMessage,
  PixelCanvas, registerCanvas,
  toast, snack, modal, closeModal,
  escapeHtml, fmtDuration, fmtClock, pct,
  animateNumber, hexA, cosmeticIcon, cosmeticName,
  clanAvatarHtml,
} from './core.js';
import {
  isExportSupported, recordTimelapse, exportFinalFrame,
  downloadBlob, suggestFilename, setTranslator,
  clipPlan, normalizeDuration, CLIP_DURATIONS, DEFAULT_CLIP_DURATION,
} from './videoExport.js';

// Передаємо перекладач у videoExport, щоб підписи у відео також перекладались.
setTranslator(t);

// ══════════════════════════════════════════════════════════════
// ЛОКАЛЬНИЙ СТАН ЕКРАНА
// ══════════════════════════════════════════════════════════════

/** Поточний стан battle-screen (скидається при кожному відкритті). */
const bt = {
  event: null,          // поточна подія
  canvas: null,         // масив кольорів полотна клану (int[])
  palette: [],          // масив hex-рядків
  selectedColor: 0,     // індекс обраного кольору
  dice: null,           // { d1, d2 } після кидку
  rotated: false,       // орієнтація прямокутника
  hoverR: -1,           // позиція курсора на полотні
  hoverC: -1,
  cooldownUntil: 0,     // мс, до якого заблоковано b-roll
  cooldownTimer: null,  // setInterval для відліку
  countdownTimer: null, // setInterval для battle-countdown
  unsub: null,          // відписка від сокета
  contributors: [],     // локальна копія внесків, оновлюється на кожен мазок
  lastCorrect: 0,       // скільки було вірних клітинок до останнього мазка

  stage: 1,             // яке полотно малюємо: 1 — основне, 2 — друга фігура
  canvas2: null,        // полотно другої фігури (null, доки її не обрали)
  stage2: null,         // myBoard.stage2 як його віддав сервер
  bonus: null,          // myBoard.bonus: поріг, чи відкрито, що обрано
  rolls: null,          // myBoard.rolls: { used, limit, bonus, left, resetsAt }
  rollsTimer: null,     // setInterval для «поновляться через …»
  canChooseBonus: null, // роль у клані; null — ще не питали
};

/**
 * ЕКОНОМІКИ ТУТ НЕМАЄ СВІДОМО.
 *
 * Сервер віддає economy.enabled = false, і поки прапорець вимкнений,
 * інтерфейс не показує ані кнопки, ані сірої заглушки, ані «скоро».
 * Заглушка гірша за відсутність: гравець починає планувати покупку,
 * якої ще немає, і кожен показ вимкненої вітрини — це обіцянка з датою,
 * якої ми не давали. Точка входу зʼявиться тоді ж, коли й товар.
 */

/**
 * Оновлює локальний список внесків після мазка.
 *
 * Сервер повертає повний список лише на завантаженні екрана, а панель
 * "хто скільки зробив" має оживати одразу — і від власних мазків,
 * і від мазків одноклановців із сокета.
 */
function bumpContributor(id, name, gain) {
  if (!id) return;
  let row = bt.contributors.find((c) => c.id === id);
  if (!row) {
    row = { id, name: name || '—', placements: 0, gain: 0, isMe: id === state.profile?.id };
    bt.contributors.push(row);
  }
  if (name) row.name = name;
  row.placements += 1;
  row.gain += Math.max(0, gain || 0);
  bt.contributors.sort((a, b) => b.gain - a.gain);
}

/**
 * Локальний стан таймлапсу.
 *
 * `clock` — час УСЕРЕДИНІ кліпу, а не логічний час події. Плеєр і запис
 * ідуть за однією розкладкою (clipPlan), тому перегляд показує рівно те
 * саме й рівно стільки ж, скільки триватиме завантажений файл.
 */
const tl = {
  data: null,       // відповідь /api/battle/timelapse
  frameId: null,    // requestAnimationFrame handle
  playing: false,
  startWall: 0,     // performance.now() коли запустили
  startClock: 0,    // позиція в кліпі, з якої запустили
  clock: 0,         // поточна позиція в кліпі, мс
  duration: DEFAULT_CLIP_DURATION, // спільна тривалість: і перегляд, і файл
  stage: 1,         // яку фігуру показуємо
};

// ══════════════════════════════════════════════════════════════
// АКТИВНЕ ПОЛОТНО
//
// Друга фігура ділить із основною все: кубики, палітру, полотно на
// екрані. Тому весь рендер питає «що зараз активне» тут, а не
// розгалужується на кожному виклику.
// ══════════════════════════════════════════════════════════════

/** Ціль активного полотна: основна картинка або друга фігура. */
function activeArt() {
  if (bt.stage === 2 && bt.stage2?.target) {
    return {
      pixels: bt.stage2.target,
      palette: bt.stage2.palette,
      name: bt.stage2.name,
      filledCount: bt.stage2.filledCount,
    };
  }
  return bt.event?.target || null;
}

function activeCanvas() {
  return bt.stage === 2 ? bt.canvas2 : bt.canvas;
}

/** Друга фігура доступна для малювання лише коли її вже обрали. */
function stage2Ready() {
  return !!(bt.stage2?.artKey && bt.canvas2);
}

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ ПОЛОТЕН
// ══════════════════════════════════════════════════════════════
let pcTarget = null;   // PixelCanvas для цілі (#battle-target)
let pcMain = null;     // PixelCanvas для полотна клану (#battle-canvas)
let pcTimelapse = null; // PixelCanvas для таймлапсу (#tl-canvas)

/**
 * Контейнери, яких немає в index.html.
 *
 * Розмітка кланового екрана не знає ні про денну норму кидків, ні про
 * другу фігуру. Створюємо їх один раз тут і ставимо впритул до того,
 * що вони пояснюють: норму — під кнопкою кидка, перемикач фігур — над
 * полотном, прогрес другої фігури — у бічну колонку.
 */
function ensureHost(id, anchor, className) {
  if (!anchor) return null;
  let el = document.getElementById(id);
  if (el) return el;
  el = document.createElement('div');
  el.id = id;
  el.className = className;
  anchor.parentElement.insertBefore(el, anchor);
  return el;
}

function initHosts() {
  const statusEl = document.getElementById('b-status');
  ensureHost('b-rolls', statusEl, 'roll-allowance hidden');

  const wrap = document.getElementById('battle-canvas')?.closest('.canvas-wrap');
  ensureHost('b-stage-switch', wrap, 'stage-host hidden');

  const standingsPanel = document.getElementById('battle-standings')?.closest('.panel');
  ensureHost('b-stage-panel', standingsPanel, 'panel hidden');

  // Екран таймлапсу: назва фази в смузі плеєра й вкладки фігур над нею.
  const bar = document.getElementById('tl-track')?.closest('.timelapse-bar');
  ensureHost('tl-phase', document.getElementById('tl-speed'), 'tl-phase');
  ensureHost('tl-stages', bar, 'tl-stages hidden');
}

function initCanvases() {
  const targetEl = document.getElementById('battle-target');
  const mainEl = document.getElementById('battle-canvas');
  if (targetEl && !pcTarget) {
    pcTarget = registerCanvas(new PixelCanvas(targetEl, { size: 16, gap: 1, minCell: 4, maxCell: 9 }));
  }
  if (mainEl && !pcMain) {
    pcMain = registerCanvas(new PixelCanvas(mainEl, { size: 16, gap: 1, minCell: 6, maxCell: 20 }));
    pcMain.onHover(onMainHover);
    pcMain.onPick(onMainPick);
    pcMain.onLeave(onMainLeave);
  }
  const tlEl = document.getElementById('tl-canvas');
  if (tlEl && !pcTimelapse) {
    pcTimelapse = registerCanvas(new PixelCanvas(tlEl, { size: 16, gap: 1, minCell: 6, maxCell: 20 }));
  }
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ ПОЛОТЕН
// ══════════════════════════════════════════════════════════════

/** Малює ціль активного полотна у #battle-target. */
function drawTarget() {
  if (!pcTarget || !bt.event) return;
  const target = activeArt();
  const size = bt.event.size;
  if (!target) return;
  pcTarget.setSize(size);
  pcTarget.setDraw((ctx, pc) => {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = target.pixels[r * size + c];
        if (idx === -1) {
          pc.cellFill(r, c, '#141324');
        } else {
          pc.cellFill(r, c, target.palette[idx]);
        }
      }
    }
  });
  pcTarget.draw();
}

/** Малює активне полотно клану в #battle-canvas із привидом цілі. */
function drawMain() {
  if (!pcMain || !bt.event) return;
  const target = activeArt();
  const canvas = activeCanvas();
  if (!target || !canvas) return;
  const size = bt.event.size;
  // Фігури мають РІЗНІ палітри, і під час перемикання індекс із чужої
  // може на мить не мати кольору. Це не привід гасити все полотно.
  const palette = target.palette;
  const colorAt = (idx) => palette[idx] || '#8a86a8';

  pcMain.setSize(size);
  pcMain.setDraw((ctx, pc) => {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const i = r * size + c;
        const tIdx = target.pixels[i];
        const cIdx = canvas[i];

        if (cIdx === -1) {
          // Непофарбована клітинка: темний фон + привид цілі
          pc.cellFill(r, c, '#141324', { shade: false });
          if (tIdx !== -1) {
            const ghostColor = hexA(colorAt(tIdx), 0.16);
            const { x, y, s } = pc.xy(r, c);
            ctx.fillStyle = ghostColor;
            ctx.fillRect(x, y, s, s);
          }
        } else {
          pc.cellFill(r, c, colorAt(cIdx));
          // Помилкова клітинка — червоний обрис
          if (tIdx !== cIdx) {
            pc.cellOutline(r, c, 'rgba(220,50,50,0.75)', 1.5);
          }
        }
      }
    }

    // Прев'ю прямокутника при наведенні
    if (bt.dice && bt.hoverR >= 0) {
      const { d1, d2 } = bt.dice;
      const w = bt.rotated ? d1 : d2;
      const h = bt.rotated ? d2 : d1;
      const r0 = clampRow(bt.hoverR, h, size);
      const c0 = clampCol(bt.hoverC, w, size);

      const col = bt.selectedColor;
      const previewColor = colorAt(col);

      for (let dr = 0; dr < h; dr++) {
        for (let dc = 0; dc < w; dc++) {
          const rr = r0 + dr;
          const cc = c0 + dc;
          const { x, y, s } = pc.xy(rr, cc);
          ctx.fillStyle = hexA(previewColor, 0.55);
          ctx.fillRect(x, y, s, s);
        }
      }
      // Обводка прямокутника прев'ю
      const { x: px0, y: py0 } = pc.xy(r0, c0);
      const { x: px1, y: py1, s } = pc.xy(r0 + h - 1, c0 + w - 1);
      ctx.strokeStyle = previewColor;
      ctx.lineWidth = 2;
      ctx.strokeRect(px0 + 1, py0 + 1, px1 + s - px0 - 2, py1 + s - py0 - 2);
    }
  });
  pcMain.draw();
}

/** Допоміжна: центрування рядка з кліщами. */
function clampRow(r, h, size) {
  const r0 = r - Math.floor(h / 2);
  return Math.max(0, Math.min(size - h, r0));
}

function clampCol(c, w, size) {
  const c0 = c - Math.floor(w / 2);
  return Math.max(0, Math.min(size - w, c0));
}

// ══════════════════════════════════════════════════════════════
// ВЗАЄМОДІЯ З ОСНОВНИМ ПОЛОТНОМ
// ══════════════════════════════════════════════════════════════

function onMainHover(r, c) {
  bt.hoverR = r;
  bt.hoverC = c;
  if (bt.dice) drawMain();
}

function onMainLeave() {
  bt.hoverR = -1;
  bt.hoverC = -1;
  if (bt.dice) drawMain();
}

async function onMainPick(r, c) {
  if (!bt.dice || !bt.event) return;
  const { d1, d2 } = bt.dice;
  const w = bt.rotated ? d1 : d2;
  const h = bt.rotated ? d2 : d1;
  const r0 = clampRow(r, h, bt.event.size);
  const c0 = clampCol(c, w, bt.event.size);

  const statusEl = document.getElementById('b-status');
  if (statusEl) statusEl.textContent = '';

  try {
    const data = await api.post('/api/battle/paint', {
      eventId: bt.event.id,
      r: r0,
      c: c0,
      rot: bt.rotated,
      color: bt.selectedColor,
      stage: bt.stage,
    });
    bt.dice = null;
    bt.hoverR = -1;
    bt.hoverC = -1;
    applyPaintResult(data);
    startCooldown(data.cooldownMs);
    if (data.completed) {
      toast('🎉', t('battle.toast.completed'), t('battle.toast.completedBody'), '#00c2a8');
    }
  } catch (err) {
    if (err.status === 429 && err.payload?.waitMs) {
      const secs = Math.ceil(err.payload.waitMs / 1000);
      if (statusEl) statusEl.textContent = t('battle.status.cooldown', { seconds: secs });
      startCooldown(err.payload.waitMs);
    } else {
      snack(err.message, 'bad');
    }
  }
}

/** Наносить прямокутник на полотно потрібної фігури. */
function paintCell(stage, cell) {
  const canvas = stage === 2 ? bt.canvas2 : bt.canvas;
  if (!canvas || !bt.event) return;
  const { r, c, w, h, color } = cell;
  const size = bt.event.size;
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      canvas[(r + dr) * size + (c + dc)] = color;
    }
  }
}

/** Застосовує результат POST /api/battle/paint до локального стану. */
function applyPaintResult(data) {
  if (!bt.event) return;
  const stage = Number(data.stage) === 2 ? 2 : 1;
  const { stats } = data;
  paintCell(stage, data.cell);

  if (data.rolls) bt.rolls = data.rolls;
  renderRolls();

  if (stage === 2) {
    // Друга фігура має власний лічильник: у таблицю кланів вона не йде,
    // тож підмішувати її до головних цифр не можна.
    if (bt.stage2) {
      bt.stage2.stats = stats;
      bt.stage2.placements = (bt.stage2.placements || 0) + 1;
      bt.stage2.myGain = (bt.stage2.myGain || 0) + Math.max(0, data.gain || 0);
      bt.stage2.myPlacements = (bt.stage2.myPlacements || 0) + 1;
    }
    renderStagePanel();
  } else {
    updateStats(stats);
    bt.lastCorrect = stats.correct;
    bumpContributor(state.profile?.id, state.profile?.name, data.gain);
    renderContributorList();
    // Перший мазок створює дошку клану, і доти клан відсутній у таблиці.
    // Без цього оновлення гравець не бачить себе в рейтингу до перезаходу.
    scheduleStandingsRefresh();
    renderStagePanel();
  }
  drawMain();
  renderPalette();
}

// ══════════════════════════════════════════════════════════════
// ОНОВЛЕННЯ ТАБЛИЦІ КЛАНІВ
// Тягнути її на кожен мазок марно, тому робимо це з невеликою
// затримкою після дії і далі періодично, поки екран відкритий.
// ══════════════════════════════════════════════════════════════
let standingsTimer = null;
let standingsPoll = null;

async function refreshStandings() {
  if (!bt.event) return;
  try {
    const data = await api.get(`/api/battle/standings?eventId=${encodeURIComponent(bt.event.id)}`);
    renderStandings(data.standings || []);
  } catch {
    // Таблиця — не критичний елемент: тиха невдача краще за тост поверх гри.
  }
}

function scheduleStandingsRefresh(delay = 400) {
  if (standingsTimer) clearTimeout(standingsTimer);
  standingsTimer = setTimeout(() => {
    standingsTimer = null;
    refreshStandings();
  }, delay);
}

function startStandingsPoll() {
  stopStandingsPoll();
  standingsPoll = setInterval(() => {
    if (state.screen !== 'battle-screen') {
      stopStandingsPoll();
      return;
    }
    refreshStandings();
  }, 30000);
}

function stopStandingsPoll() {
  if (standingsPoll) {
    clearInterval(standingsPoll);
    standingsPoll = null;
  }
  if (standingsTimer) {
    clearTimeout(standingsTimer);
    standingsTimer = null;
  }
}

// ══════════════════════════════════════════════════════════════
// КИДОК КУБИКІВ
// ══════════════════════════════════════════════════════════════

function setupRollButton() {
  const rollBtn = document.getElementById('b-roll');
  const rotBtn = document.getElementById('b-rotate');
  if (!rollBtn) return;

  rollBtn.onclick = async () => {
    if (!bt.event) return;
    if (Date.now() < bt.cooldownUntil) return;

    rollBtn.disabled = true;
    const statusEl = document.getElementById('b-status');
    if (statusEl) statusEl.textContent = '';

    try {
      const data = await api.post('/api/battle/roll', { eventId: bt.event.id });
      const [d1, d2] = data.dice;
      bt.dice = { d1, d2 };
      bt.rotated = false;
      if (data.rolls) bt.rolls = data.rolls;
      renderRolls();
      animateDice(d1, d2);
      updateRectHint();
    } catch (err) {
      if (err.status === 429 && err.payload?.waitMs) {
        const secs = Math.ceil(err.payload.waitMs / 1000);
        if (statusEl) statusEl.textContent = t('battle.status.cooldown', { seconds: secs });
        startCooldown(err.payload.waitMs);
      } else if (isRollLimit(err)) {
        applyRollLimit(err.payload?.rolls);
      } else {
        snack(err.message, 'bad');
        refreshRollButton();
      }
    }
  };

  if (rotBtn) {
    rotBtn.onclick = () => {
      bt.rotated = !bt.rotated;
      updateRectHint();
      if (bt.hoverR >= 0) drawMain();
    };
  }
}

function animateDice(d1, d2) {
  const el1 = document.getElementById('b-die1');
  const el2 = document.getElementById('b-die2');
  if (!el1 || !el2) return;

  el1.classList.add('rolling');
  el2.classList.add('rolling');

  setTimeout(() => {
    el1.classList.remove('rolling');
    el2.classList.remove('rolling');
    el1.textContent = d1;
    el2.textContent = d2;
    updateRectHint();
    // Стан кнопки після анімації вирішує не ця функція: за нею може
    // стояти і кулдаун, і вичерпана денна норма.
    refreshRollButton();
  }, 420);
}

function updateRectHint() {
  const rectEl = document.getElementById('b-rect');
  if (!rectEl || !bt.dice) return;
  const { d1, d2 } = bt.dice;
  const w = bt.rotated ? d1 : d2;
  const h = bt.rotated ? d2 : d1;
  rectEl.textContent = `${w}×${h}`;
}

// ══════════════════════════════════════════════════════════════
// КУЛДАУН КНОПКИ КИДКУ
// ══════════════════════════════════════════════════════════════

function startCooldown(ms) {
  if (!ms || ms <= 0) return;
  bt.cooldownUntil = Date.now() + ms;
  const rollBtn = document.getElementById('b-roll');
  if (!rollBtn) return;
  rollBtn.disabled = true;

  if (bt.cooldownTimer) clearInterval(bt.cooldownTimer);
  bt.cooldownTimer = setInterval(() => {
    const remaining = bt.cooldownUntil - Date.now();
    if (remaining <= 0) {
      clearInterval(bt.cooldownTimer);
      bt.cooldownTimer = null;
      refreshRollButton();
    } else {
      rollBtn.textContent = t('battle.rollCooldown', { seconds: Math.ceil(remaining / 1000) });
    }
  }, 200);
}

// ══════════════════════════════════════════════════════════════
// ДЕННА НОРМА КИДКІВ
//
// Вичерпана норма — це НЕ помилка, а звичайний стан доби, тож і
// виглядати вона має відповідно: спокійна панель із часом поновлення
// замість червоного тосту з текстом серверної відмови.
// ══════════════════════════════════════════════════════════════

/** Опівніч UTC — момент, коли норма поновиться. */
function rollsResetAt() {
  if (bt.rolls?.resetsAt) return bt.rolls.resetsAt;
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 86400000;
}

function rollsLeft() {
  return bt.rolls ? Math.max(0, bt.rolls.left) : null;
}

/**
 * Ліміт розпізнаємо і за кодом сервера, і за власним лічильником:
 * якщо код колись не долетить, гравець усе одно побачить пояснення,
 * а не «Кидки на сьогодні вичерпано» червоним тостом.
 */
function isRollLimit(err) {
  return err?.code === 'roll_limit' || err?.payload?.code === 'roll_limit' || rollsLeft() === 0;
}

function applyRollLimit(rolls) {
  if (rolls) bt.rolls = rolls;
  else if (bt.rolls) bt.rolls = { ...bt.rolls, left: 0 };
  renderRolls();
  refreshRollButton();
  const statusEl = document.getElementById('b-status');
  if (statusEl) {
    statusEl.textContent = t('battle.rolls.spentBody', { time: fmtDuration(rollsResetAt() - Date.now()) });
  }
}

/** Єдине місце, яке вирішує стан кнопки кидка: кулдаун, норма, кубики на руках. */
function refreshRollButton() {
  const rollBtn = document.getElementById('b-roll');
  if (!rollBtn) return;
  if (Date.now() < bt.cooldownUntil) return; // напис веде відлік кулдауну

  // Виданий кидок лишається на руках і за вичерпаної норми — його видно
  // на кубиках і ним можна малювати. А ось кнопка нового кидка мусить
  // згаснути: інакше вона обіцяє те, чого до опівночі не буде.
  if (rollsLeft() === 0) {
    rollBtn.disabled = true;
    rollBtn.textContent = t('battle.rolls.buttonSpent');
    return;
  }
  rollBtn.disabled = false;
  rollBtn.textContent = t('battle.roll');
}

/** Панель «скільки кидків лишилось сьогодні». Створюється поряд із кнопкою. */
function renderRolls() {
  const host = document.getElementById('b-rolls');
  if (!host) return;
  if (!bt.rolls) {
    host.innerHTML = '';
    host.classList.add('hidden');
    return;
  }
  host.classList.remove('hidden');

  const { used, limit, bonus, left } = bt.rolls;
  const total = limit + (bonus || 0);
  const share = total > 0 ? Math.max(0, Math.min(1, left / total)) : 0;
  const resetIn = fmtDuration(rollsResetAt() - Date.now());
  host.classList.toggle('spent', left <= 0);

  host.innerHTML = `
    <div class="ra-head">
      <span class="ra-title">${escapeHtml(t('battle.rolls.title'))}</span>
      <span class="ra-count"><b>${left}</b> / ${total}</span>
    </div>
    <div class="ra-bar"><div class="ra-fill" style="width:${(share * 100).toFixed(1)}%"></div></div>
    <div class="ra-foot">${escapeHtml(
      left > 0
        ? t('battle.rolls.resetsIn', { time: resetIn })
        : t('battle.rolls.spent', { time: resetIn })
    )}${bonus ? ` · ${escapeHtml(t('battle.rolls.bonus', { count: bonus }))}` : ''}</div>
    <div class="ra-used tiny muted">${escapeHtml(t('battle.rolls.used', { count: used }))}</div>
  `;
}

/** Раз на хвилину оновлюємо «через скільки» — інакше напис протухає. */
function startRollsTicker() {
  stopRollsTicker();
  bt.rollsTimer = setInterval(() => {
    if (state.screen !== 'battle-screen') {
      stopRollsTicker();
      return;
    }
    // Опівночі норма поновлюється сама — перепитуємо подію, щоб не
    // тримати гравця в стані «кидків немає» до перезаходу.
    if (bt.rolls && bt.rolls.left <= 0 && Date.now() >= rollsResetAt()) {
      loadEvent(document.getElementById('battle-period')?.value || 'weekly');
      return;
    }
    renderRolls();
  }, 60000);
}

function stopRollsTicker() {
  if (bt.rollsTimer) {
    clearInterval(bt.rollsTimer);
    bt.rollsTimer = null;
  }
}

// ══════════════════════════════════════════════════════════════
// ПАЛІТРА
// ══════════════════════════════════════════════════════════════

function renderPalette() {
  const el = document.getElementById('battle-palette');
  if (!el || !bt.event) return;
  const target = activeArt();
  if (!target) return;
  const palette = target.palette;
  const pixels = target.pixels;
  const canvas = activeCanvas();

  // Підраховуємо скільки клітинок кожного кольору ще не відтворено правильно
  const remaining = new Array(palette.length).fill(0);
  for (let i = 0; i < pixels.length; i++) {
    const tIdx = pixels[i];
    if (tIdx === -1) continue;
    if (!canvas || canvas[i] !== tIdx) {
      remaining[tIdx]++;
    }
  }

  el.innerHTML = palette.map((hex, idx) => `
    <div class="swatch${idx === bt.selectedColor ? ' active' : ''}"
         style="background:${hex}"
         data-idx="${idx}">
      <span class="swatch-count">${remaining[idx]}</span>
    </div>
  `).join('');

  el.querySelectorAll('.swatch').forEach((sw) => {
    sw.onclick = () => {
      bt.selectedColor = Number(sw.dataset.idx);
      renderPalette();
    };
  });
}

// ══════════════════════════════════════════════════════════════
// СТАТИСТИКА
// ══════════════════════════════════════════════════════════════

function updateStats(stats) {
  if (!stats) return;
  const { accuracy, purity, painted, correct, targetCells } = stats;

  const accEl = document.getElementById('b-accuracy');
  const purEl = document.getElementById('b-purity');
  const corEl = document.getElementById('b-correct');
  const progEl = document.getElementById('b-progress');

  if (accEl) accEl.textContent = pct(accuracy);
  if (purEl) purEl.textContent = pct(purity);
  if (corEl) corEl.textContent = `${correct} / ${targetCells}`;
  if (progEl) progEl.style.width = pct(accuracy);
}

function updateBoardMeta(myBoard) {
  if (!myBoard) return;
  const { stats, contributors, placements } = myBoard;

  const contribEl = document.getElementById('b-contrib');
  const placEl = document.getElementById('b-placements');

  if (contribEl) animateNumber(contribEl, contributors || 0);
  if (placEl) animateNumber(placEl, placements || 0);
  if (stats) updateStats(stats);
}

// ══════════════════════════════════════════════════════════════
// ДРУГА ФІГУРА
//
// Найдорожча помилка цього екрана — намалювати не на тому полотні:
// кидок витрачено, а працює він на іншу мету. Тому активна фігура
// позначена трьома незалежними способами: перемикач, рамка полотна
// й підпис над ним. Одного мало — кожен окремо можна не помітити.
// ══════════════════════════════════════════════════════════════

/** Перемикає активне полотно й перемальовує все, що від нього залежить. */
function setStage(stage) {
  const next = stage === 2 && stage2Ready() ? 2 : 1;
  if (next === bt.stage) return;
  bt.stage = next;
  // Кубики лишаються на руках: кидок належить гравцеві, а не полотну.
  // А обраний колір скидаємо — палітри у фігур різні, і той самий
  // індекс означає в них різне.
  bt.hoverR = -1;
  bt.hoverC = -1;
  bt.selectedColor = 0;

  drawTarget();
  drawMain();
  renderPalette();
  renderStageSwitch();
  renderStagePanel();
  const nameEl = document.getElementById('battle-artname');
  if (nameEl) nameEl.textContent = activeArt()?.name || '—';
  snack(t('battle.stage.switched', { name: stageName(next) }), 'ok');
}

function stageName(stage) {
  return stage === 2
    ? bt.stage2?.name || t('battle.stage.two')
    : bt.event?.target?.name || t('battle.stage.one');
}

function stageAccuracy(stage) {
  const stats = stage === 2 ? bt.stage2?.stats : bt.event?.myBoard?.stats;
  return pct(stats?.accuracy || 0);
}

/**
 * Перемикач полотен над полотном. Зʼявляється лише коли є що
 * перемикати — до вибору другої фігури він лише плутав би.
 */
function renderStageSwitch() {
  const host = document.getElementById('b-stage-switch');
  if (!host) return;
  const wrap = document.getElementById('battle-canvas')?.closest('.canvas-wrap');

  if (!stage2Ready()) {
    host.innerHTML = '';
    host.classList.add('hidden');
    if (wrap) {
      wrap.classList.remove('stage-alt');
      wrap.removeAttribute('data-stage-label');
    }
    return;
  }
  host.classList.remove('hidden');

  const tabs = [
    { no: 1, name: t('battle.stage.one'), hint: t('battle.stage.oneHint') },
    { no: 2, name: t('battle.stage.two'), hint: t('battle.stage.twoHint') },
  ];
  host.innerHTML = `
    <div class="stage-switch">
      ${tabs.map((tab) => `
        <button class="stage-btn${tab.no === bt.stage ? ' active' : ''}" data-stage="${tab.no}">
          <span class="stage-num">${tab.no}</span>
          <span class="stage-txt">
            <b>${escapeHtml(tab.name)}</b>
            <i>${escapeHtml(t('battle.stage.accuracy', { value: stageAccuracy(tab.no) }))} · ${escapeHtml(tab.hint)}</i>
          </span>
        </button>`).join('')}
    </div>
    <div class="stage-active${bt.stage === 2 ? ' alt' : ''}">
      ${escapeHtml(bt.stage === 2 ? t('battle.stage.activeTwo') : t('battle.stage.activeOne'))}
      <span class="stage-active-name">${escapeHtml(stageName(bt.stage))}</span>
    </div>
  `;
  host.querySelectorAll('.stage-btn').forEach((btn) => {
    btn.onclick = () => setStage(Number(btn.dataset.stage));
  });

  if (wrap) {
    wrap.classList.toggle('stage-alt', bt.stage === 2);
    wrap.setAttribute('data-stage-label', bt.stage === 2 ? t('battle.stage.two') : t('battle.stage.one'));
  }
}

/**
 * Бічна панель другої фігури: поріг, вибір або власний прогрес.
 * Прогрес другої фігури живе окремо від головних цифр — вона не входить
 * у таблицю кланів, і плутати ці два числа не можна.
 */
function renderStagePanel() {
  const host = document.getElementById('b-stage-panel');
  if (!host) return;
  const board = bt.event?.myBoard;
  if (!board || !bt.bonus) {
    host.innerHTML = '';
    host.classList.add('hidden');
    return;
  }
  host.classList.remove('hidden');

  const threshold = pct(bt.bonus.threshold || 0.7);
  const accuracy = board.stats?.accuracy || 0;

  // ── Ще не відкрито: показуємо, скільки лишилось до порога.
  if (!bt.bonus.unlocked) {
    const share = Math.min(1, accuracy / (bt.bonus.threshold || 0.7));
    host.innerHTML = `
      <div class="panel-title">${escapeHtml(t('battle.bonus.lockedTitle'))}</div>
      <div class="note small">${escapeHtml(t('battle.bonus.locked', { threshold }))}</div>
      <div class="progress" style="margin-top:9px"><div class="progress-fill" style="width:${(share * 100).toFixed(1)}%"></div></div>
      <div class="tiny muted" style="margin-top:6px">${escapeHtml(
        t('battle.bonus.lockedProgress', { accuracy: pct(accuracy), threshold })
      )}</div>`;
    return;
  }

  // ── Відкрито, але картинку ще не обрали.
  if (!stage2Ready()) {
    const canChoose = bt.canChooseBonus !== false;
    host.innerHTML = `
      <div class="panel-title">${escapeHtml(t('battle.bonus.unlockedTitle'))}</div>
      <div class="note small">${escapeHtml(t('battle.bonus.unlocked', { threshold }))}</div>
      ${canChoose
        ? `<button class="btn btn-primary btn-sm" id="b-bonus-choose" style="margin-top:10px;width:100%">${escapeHtml(t('battle.bonus.chooseBtn'))}</button>`
        : `<div class="clan-note" style="margin-top:10px">${escapeHtml(t('battle.bonus.waitLeader'))}</div>`}`;
    const btn = host.querySelector('#b-bonus-choose');
    if (btn) btn.onclick = openBonusChooser;
    return;
  }

  // ── Обрано: власний прогрес другої фігури.
  const s2 = bt.stage2;
  const stats = s2.stats || {};
  host.innerHTML = `
    <div class="row" style="margin-bottom:8px">
      <span class="panel-title" style="margin:0">${escapeHtml(t('battle.stage.progressTitle'))}</span>
      <span class="spacer"></span>
      <span class="tiny mono">${escapeHtml(s2.name || '')}</span>
    </div>
    <div class="stat-grid">
      <div class="stat"><div class="stat-label">${escapeHtml(t('battle.standings.accuracy'))}</div><div class="stat-value good">${pct(stats.accuracy || 0)}</div></div>
      <div class="stat"><div class="stat-label">${escapeHtml(t('battle.contributors.strokesShort'))}</div><div class="stat-value">${s2.placements || 0}</div></div>
      <div class="stat"><div class="stat-label">${escapeHtml(t('battle.stage.mine'))}</div><div class="stat-value">${s2.myGain || 0}</div></div>
    </div>
    <div class="progress" style="margin-top:10px"><div class="progress-fill" style="width:${((stats.accuracy || 0) * 100).toFixed(1)}%"></div></div>
    <div class="clan-note" style="margin-top:10px">${escapeHtml(t('battle.stage.noteTwo'))}</div>
    <button class="btn btn-outline btn-sm" id="b-stage-goto" style="margin-top:10px;width:100%">${escapeHtml(
      bt.stage === 2 ? t('battle.stage.gotoOne') : t('battle.stage.gotoTwo')
    )}</button>`;
  const goto = host.querySelector('#b-stage-goto');
  if (goto) goto.onclick = () => setStage(bt.stage === 2 ? 1 : 2);
}

/** Малює прев'ю картинки у звичайне canvas — PixelCanvas тут завеликий. */
function drawPreview(el, pixels, size, palette) {
  const ctx = el.getContext('2d');
  const cell = Math.max(1, Math.floor(el.width / size));
  ctx.fillStyle = '#131222';
  ctx.fillRect(0, 0, el.width, el.height);
  const off = Math.floor((el.width - cell * size) / 2);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const v = pixels[r * size + c];
      if (v === -1 || v == null) continue;
      ctx.fillStyle = palette[v] || '#888';
      ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
    }
  }
}

/** Вікно вибору другої фігури. Рішення спільне на клан і незворотне. */
async function openBonusChooser() {
  if (!bt.event) return;
  let data;
  try {
    data = await api.get(
      `/api/battle/bonus?eventId=${encodeURIComponent(bt.event.id)}&clanId=${encodeURIComponent(bt.event.myBoard.clanId)}`
    );
  } catch (err) {
    snack(err.message || t('battle.bonus.loadError'), 'bad');
    return;
  }

  const options = data.bonus?.options || data.options || [];
  if (!options.length) {
    snack(t('battle.bonus.loadError'), 'bad');
    return;
  }

  modal(`
    <div class="modal-title">${escapeHtml(t('battle.bonus.chooseTitle'))}</div>
    <div class="note small" style="margin-bottom:12px">${escapeHtml(t('battle.bonus.chooseIntro'))}</div>
    <div class="bonus-options">
      ${options.map((opt, i) => `
        <div class="bonus-option" data-art="${escapeHtml(opt.artKey)}">
          <canvas width="150" height="150"></canvas>
          <div class="bonus-name">${escapeHtml(opt.name)}</div>
          <div class="tiny muted">${escapeHtml(t('battle.bonus.cells', { count: opt.filledCount }))}</div>
          <button class="btn btn-primary btn-xs" data-pick="${i}">${escapeHtml(t('battle.bonus.confirm'))}</button>
        </div>`).join('')}
    </div>
  `, (box) => {
    box.querySelectorAll('.bonus-option').forEach((card, i) => {
      const opt = options[i];
      const size = data.bonus?.size || data.size || bt.event.size;
      drawPreview(card.querySelector('canvas'), opt.pixels, size, opt.palette);
      card.querySelector('[data-pick]').onclick = () => chooseBonus(opt.artKey);
    });
  });
}

async function chooseBonus(artKey) {
  try {
    const data = await api.post('/api/battle/bonus/choose', { eventId: bt.event.id, artKey });
    closeModal();
    applyStage2(data.stage2);
    toast('🎨', t('battle.bonus.chosenTitle'), t('battle.bonus.chosen', { name: bt.stage2?.name || '' }), 'var(--accent)');
  } catch (err) {
    const forbidden = err.code === 'forbidden' || err.payload?.code === 'forbidden';
    snack(forbidden ? t('battle.bonus.forbidden') : err.message, 'bad');
    if (forbidden) {
      bt.canChooseBonus = false;
      closeModal();
      renderStagePanel();
    }
  }
}

/** Приймає publicStage2 із сервера й піднімає локальні полотна під нього. */
function applyStage2(stage2) {
  bt.stage2 = stage2 || null;
  bt.canvas2 = stage2?.canvas ? stage2.canvas.slice() : null;
  if (stage2?.artKey) {
    // Свій внесок сервер віддає списком — витягуємо, щоб панель не
    // починала рахунок з нуля після кожного перезаходу.
    const mine = (stage2.contributors || []).find((c) => c.id === state.profile?.id);
    bt.stage2.myGain = mine?.gain || 0;
    bt.stage2.myPlacements = mine?.placements || 0;
  }
  // Фігуру могли скасувати лише разом із подією, але полотно вже могло
  // бути активним — не лишаємо гравця на неіснуючій сцені.
  if (bt.stage === 2 && !stage2Ready()) bt.stage = 1;
  renderStageSwitch();
  renderStagePanel();
}

/**
 * Роль у клані потрібна лише щоб не пропонувати кнопку тому, кому
 * сервер усе одно відмовить. Питаємо один раз і тільки коли вибір
 * справді на часі.
 */
async function ensureBonusRole() {
  if (bt.canChooseBonus !== null) return;
  try {
    const data = await api.get('/api/clans/mine');
    bt.canChooseBonus = ['leader', 'officer'].includes(data.clan?.viewerRole);
  } catch {
    // Не знаємо ролі — показуємо кнопку: чесна відмова сервера краща
    // за приховану можливість.
    bt.canChooseBonus = true;
  }
  renderStagePanel();
}

// ══════════════════════════════════════════════════════════════
// ТАБЛИЦЯ РЕЙТИНГУ
// ══════════════════════════════════════════════════════════════

function renderStandings(standings) {
  const el = document.getElementById('battle-standings');
  if (!el) return;
  const myClanId = state.profile?.clan?.id || null;

  el.innerHTML = standings.map((row) => {
    const rankClass = row.rank === 1 ? 'gold' : row.rank === 2 ? 'silver' : row.rank === 3 ? 'bronze' : '';
    const meClass = row.clanId === myClanId ? ' me' : '';
    const c = row.clan;
    const p = row.parts;
    // Значок стоїть окремою колонкою між місцем і назвою: усередині
    // .lb-name він зламав би обрізання довгих назв трикрапкою.
    return `
      <div class="lb-row${meClass}">
        <span class="lb-rank${rankClass ? ' ' + rankClass : ''}">${row.rank}</span>
        ${clanAvatarHtml(c, 30)}
        <div class="lb-name">
          <span><b>${escapeHtml(c.tag)}</b> ${escapeHtml(c.name)}</span>
          <div class="lb-sub">
            ${t('battle.standings.accuracy')} ${p.accuracy} · ${t('battle.standings.purity')} ${p.purity} · ${t('battle.standings.activity')} ${p.activity} · ${t('battle.standings.efficiency')} ${p.efficiency} · ${t('battle.standings.speed')} ${p.speed}
          </div>
        </div>
        <span class="lb-score">${row.total}</span>
      </div>
    `;
  }).join('');
}

// ══════════════════════════════════════════════════════════════
// УЧАСНИКИ
// ══════════════════════════════════════════════════════════════

/** Приймає свіжий список від сервера і перемальовує панель. */
function renderContributors(myBoard) {
  if (!myBoard) return;
  bt.contributors = (myBoard.contributorList || []).map((c) => ({ ...c }));
  bt.lastCorrect = myBoard.stats?.correct || 0;
  renderContributorList();
}

/**
 * Малює панель внесків із локального стану.
 * Видимість "хто скільки зробив" — головний соціальний важіль режиму:
 * саме вона мотивує пасивних учасників долучитися.
 */
function renderContributorList() {
  const el = document.getElementById('battle-contributors');
  if (!el) return;

  if (!bt.contributors.length) {
    el.innerHTML = `<div class="muted small" style="padding:8px">${t('battle.contributors.empty')}</div>`;
    return;
  }

  el.innerHTML = bt.contributors
    .map((c, i) => `
      <div class="lb-row${c.isMe ? ' me' : ''}">
        <span class="lb-rank">${i + 1}</span>
        <span class="lb-name">${escapeHtml(c.name)}</span>
        <span class="lb-sub">${t('battle.contributors.strokes', { count: c.placements })}</span>
        <span class="lb-score">+${c.gain}</span>
      </div>`)
    .join('');
}

// ══════════════════════════════════════════════════════════════
// ЗВОРОТНИЙ ВІДЛІК
// ══════════════════════════════════════════════════════════════

function startCountdown(endsAt) {
  stopCountdown();
  const el = document.getElementById('battle-countdown');
  if (!el) return;

  function tick() {
    const remaining = endsAt - Date.now();
    el.textContent = fmtClock(Math.max(0, remaining));
  }
  tick();
  bt.countdownTimer = setInterval(tick, 1000);
}

function stopCountdown() {
  if (bt.countdownTimer) {
    clearInterval(bt.countdownTimer);
    bt.countdownTimer = null;
  }
}

// ══════════════════════════════════════════════════════════════
// WEBSOCKET — ТРАНСЛЯЦІЯ МАЗКІВ КЛАНУ
// ══════════════════════════════════════════════════════════════

function subscribeSocket() {
  connectSocket();
  wsSend({ type: 'battle_subscribe', token: state.token });

  const removeHandler = onSocketMessage((msg) => {
    if (msg.type === '_open') {
      // Переплідписуємось після reconnect
      wsSend({ type: 'battle_subscribe', token: state.token });
      return;
    }
    if (msg.type !== 'battle_paint') return;
    if (!bt.event || msg.eventId !== bt.event.id) return;

    // Застосовуємо клітинку від сокета
    const { cell, stats, by } = msg;
    const stage = Number(msg.stage) === 2 ? 2 : 1;

    // Одноклановець міг обрати другу фігуру просто зараз — у нас її ще
    // немає, і мазок нікуди покласти. Перечитуємо подію замість того,
    // щоб мовчки його загубити.
    if (stage === 2 && !stage2Ready()) {
      loadEvent(bt.event.periodId);
      return;
    }

    paintCell(stage, cell);

    if (stage === 2) {
      if (bt.stage2) {
        bt.stage2.stats = stats;
        bt.stage2.placements = (bt.stage2.placements || 0) + 1;
      }
      renderStagePanel();
      renderStageSwitch();
    } else {
      // Приріст від чужого мазка сервер не надсилає — рахуємо як різницю
      // вірних клітинок до і після.
      const gain = Math.max(0, (stats?.correct || 0) - bt.lastCorrect);
      updateStats(stats);
      bt.lastCorrect = stats?.correct || bt.lastCorrect;
      if (by && by.id !== state.profile?.id) {
        bumpContributor(by.id, by.name, gain);
        renderContributorList();
      }
      scheduleStandingsRefresh(1500);
      renderStagePanel();
    }
    // Малюємо лише те полотно, що на екрані: чужий мазок по іншій
    // фігурі не має смикати картинку під рукою.
    if (stage === bt.stage) {
      drawMain();
      renderPalette();
    } else {
      renderStageSwitch();
    }

    // Показуємо snack тільки для чужих мазків
    if (by && by.id !== state.profile?.id) {
      snack(t('battle.snack.painted', { name: by.name }), 'ok');
    }
  });

  bt.unsub = () => {
    removeHandler();
    wsSend({ type: 'battle_unsubscribe' });
  };
}

function unsubscribeSocket() {
  if (bt.unsub) {
    bt.unsub();
    bt.unsub = null;
  }
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ ПОДІЇ
// ══════════════════════════════════════════════════════════════

async function loadEvent(periodId) {
  const subtitleEl = document.getElementById('battle-subtitle');
  const artNameEl = document.getElementById('battle-artname');

  try {
    const data = await api.get(`/api/battle?period=${periodId}`);
    const ev = data.event;
    bt.event = ev;

    if (subtitleEl) {
      const statusLabel = ev.status === 'active'
        ? t('battle.status.active')
        : t('battle.status.finished');
      subtitleEl.textContent = `${ev.periodLabel} · ${ev.target.name} · ${statusLabel}`;
    }
    if (artNameEl) artNameEl.textContent = ev.target.name;

    // Оновлення розмірів полотен під нову подію
    if (pcTarget) pcTarget.setSize(ev.size);
    if (pcMain) pcMain.setSize(ev.size);

    // Ініціалізація локального полотна
    if (ev.myBoard) {
      bt.canvas = ev.myBoard.canvas.slice();
    } else {
      bt.canvas = new Array(ev.size * ev.size).fill(-1);
    }

    bt.palette = ev.target.palette;
    bt.rolls = ev.myBoard?.rolls || null;
    bt.bonus = ev.myBoard?.bonus || null;
    applyStage2(ev.myBoard?.stage2 || null);

    // Виданий і ще не намальований кидок сервер тримає на дошці —
    // після перезавантаження сторінки він має лишитись на руках.
    const held = ev.myBoard?.pendingDice;
    if (held?.length === 2) {
      bt.dice = { d1: held[0], d2: held[1] };
      bt.rotated = false;
      const die1 = document.getElementById('b-die1');
      const die2 = document.getElementById('b-die2');
      if (die1) die1.textContent = held[0];
      if (die2) die2.textContent = held[1];
      updateRectHint();
    }

    if (artNameEl) artNameEl.textContent = activeArt()?.name || ev.target.name;

    drawTarget();
    drawMain();
    renderPalette();
    renderStandings(ev.standings || []);
    renderRolls();
    refreshRollButton();
    renderStageSwitch();
    renderStagePanel();
    if (bt.bonus?.unlocked && !bt.bonus.chosen) ensureBonusRole();

    if (ev.myBoard) {
      updateBoardMeta(ev.myBoard);
      renderContributors(ev.myBoard);
    }

    startCountdown(ev.endsAt);

  } catch (err) {
    if (subtitleEl) subtitleEl.textContent = t('battle.status.loadError');
    snack(err.message, 'bad');
  }
}

// ══════════════════════════════════════════════════════════════
// ТАЙМЛАПС — ПЛЕЄР
// ══════════════════════════════════════════════════════════════

function stopTimelapse() {
  if (tl.frameId) {
    cancelAnimationFrame(tl.frameId);
    tl.frameId = null;
  }
  tl.playing = false;
}

/** Малює знімок таймлапсу на момент логічного часу logMs. */
function tlDrawAtTime(logMs) {
  if (!tl.data || !pcTimelapse) return;
  const { size, palette, log } = tl.data;
  const canvas = new Array(size * size).fill(-1);

  for (const entry of log) {
    if (entry.t > logMs) break;
    const { r, c, w, h, ci } = entry;
    for (let dr = 0; dr < h; dr++) {
      for (let dc = 0; dc < w; dc++) {
        canvas[(r + dr) * size + (c + dc)] = ci;
      }
    }
  }

  pcTimelapse.setDraw((ctx, pc) => {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const ci = canvas[r * size + c];
        pc.cellFill(r, c, ci === -1 ? '#141324' : palette[ci], { shade: false });
      }
    }
  });
  pcTimelapse.draw();
}

/**
 * Логічний час події, який відповідає позиції в кліпі.
 *
 * Той самий перерахунок, що й у записі: під час титрів полотно порожнє,
 * у фіналі — готове. Інакше «перегляд» показував би не той кадр, що
 * потрапить у файл.
 */
function tlLogTimeAt(clockMs) {
  const plan = clipPlan(tl.duration);
  const log = tl.data?.log || [];
  const span = Math.max(1, log.length ? log[log.length - 1].t : 1);
  if (clockMs < plan.introMs) return { logMs: 0, phase: 'intro' };
  if (clockMs < plan.introMs + plan.buildMs) {
    const p = (clockMs - plan.introMs) / plan.buildMs;
    return { logMs: p * span, phase: 'build' };
  }
  return { logMs: span, phase: 'outro' };
}

/** Малює кадр кліпу й оновлює смугу, час і назву фази. */
function tlRender(clockMs) {
  if (!tl.data) return;
  const plan = clipPlan(tl.duration);
  const clock = Math.max(0, Math.min(plan.totalMs, clockMs));
  tl.clock = clock;

  const { logMs, phase } = tlLogTimeAt(clock);
  tlDrawAtTime(logMs);

  const fillEl = document.getElementById('tl-fill');
  const timeEl = document.getElementById('tl-time');
  const phaseEl = document.getElementById('tl-phase');
  if (fillEl) fillEl.style.width = `${(clock / plan.totalMs) * 100}%`;
  if (timeEl) {
    timeEl.textContent = t('battle.timelapse.clipTime', {
      now: (clock / 1000).toFixed(1),
      total: tl.duration,
    });
  }
  if (phaseEl) {
    phaseEl.textContent = t(`battle.export.phase.${phase}`);
    phaseEl.className = `tl-phase ${phase}`;
  }
}

function tlLoop() {
  if (!tl.playing || !tl.data) return;
  const plan = clipPlan(tl.duration);
  const clock = tl.startClock + (performance.now() - tl.startWall);

  if (clock >= plan.totalMs) {
    tlRender(plan.totalMs);
    tl.playing = false;
    const playBtn = document.getElementById('tl-play');
    if (playBtn) playBtn.textContent = t('battle.timelapse.play');
    return;
  }

  tlRender(clock);
  tl.frameId = requestAnimationFrame(tlLoop);
}

function tlPlay() {
  if (!tl.data) return;
  const playBtn = document.getElementById('tl-play');

  if (tl.playing) {
    stopTimelapse();
    if (playBtn) playBtn.textContent = t('battle.timelapse.play');
    return;
  }

  // Якщо дійшли до кінця — перемотуємо на початок.
  const plan = clipPlan(tl.duration);
  tl.startClock = tl.clock >= plan.totalMs - 30 ? 0 : tl.clock;
  tl.startWall = performance.now();
  tl.playing = true;
  if (playBtn) playBtn.textContent = t('battle.timelapse.pause');
  tl.frameId = requestAnimationFrame(tlLoop);
}

/**
 * ЄДИНИЙ РЕГУЛЯТОР ТРИВАЛОСТІ.
 *
 * Донедавна плеєр і експорт мали власні списки секунд, тож перегляд на
 * 30 с віддавав файл на 20 — попередній перегляд показував не те, що
 * завантажиться. Тепер значення одне (tl.duration), а обидва селекти —
 * лише його вигляд. Той, що в панелі експорту, лишається прихованим:
 * прибрати його з розмітки звідси не можна.
 */
function setupDurationControls() {
  const options = CLIP_DURATIONS.map(
    (sec) => `<option value="${sec}">${t('battle.timelapse.seconds', { count: sec })}</option>`
  ).join('');

  for (const id of ['tl-speed', 'tl-export-dur']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.innerHTML = options;
    el.value = String(tl.duration);
    el.title = t('battle.timelapse.durationTitle');
    el.onchange = () => setClipDuration(el.value);
  }
  const exportDur = document.getElementById('tl-export-dur');
  if (exportDur) exportDur.classList.add('hidden');

  // Роздільність теж портретна: квадратних варіантів більше немає.
  const res = document.getElementById('tl-export-res');
  if (res) {
    res.innerHTML = `
      <option value="1920">1080×1920</option>
      <option value="1280">720×1280</option>`;
    res.value = '1920';
  }
}

function setClipDuration(value) {
  tl.duration = normalizeDuration(value);
  for (const id of ['tl-speed', 'tl-export-dur']) {
    const el = document.getElementById(id);
    if (el) el.value = String(tl.duration);
  }
  stopTimelapse();
  const playBtn = document.getElementById('tl-play');
  if (playBtn) playBtn.textContent = t('battle.timelapse.play');
  tlRender(0);
  setExportHint();
}

/** Вкладки фігур на екрані таймлапсу. Зʼявляються, лише коли є друга. */
function renderTimelapseStages() {
  const host = document.getElementById('tl-stages');
  if (!host) return;
  if (!tl.data?.hasStage2 && tl.stage !== 2) {
    host.innerHTML = '';
    host.classList.add('hidden');
    return;
  }
  host.classList.remove('hidden');
  host.innerHTML = [1, 2]
    .map((no) => `<button class="tl-stage-tab${no === tl.stage ? ' active' : ''}" data-stage="${no}">${
      escapeHtml(no === 2 ? t('battle.timelapse.stageTwo') : t('battle.timelapse.stageOne'))
    }</button>`)
    .join('');
  host.querySelectorAll('.tl-stage-tab').forEach((btn) => {
    btn.onclick = () => {
      const no = Number(btn.dataset.stage);
      if (no !== tl.stage) openTimelapse(no);
    };
  });
}

function setupTimelapseScreen() {
  onScreen('timelapse-screen', async () => {
    stopTimelapse();
    if (pcTimelapse) {
      pcTimelapse.fit();
    }

    const playBtn = document.getElementById('tl-play');
    const trackEl = document.getElementById('tl-track');

    if (playBtn) {
      playBtn.onclick = tlPlay;
    }
    setupDurationControls();
    renderTimelapseStages();

    if (trackEl) {
      trackEl.onclick = (e) => {
        if (!tl.data) return;
        const box = trackEl.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));

        stopTimelapse();
        if (playBtn) playBtn.textContent = t('battle.timelapse.play');
        tl.startClock = frac * clipPlan(tl.duration).totalMs;
        tlRender(tl.startClock);
      };
    }
  });
}

// ══════════════════════════════════════════════════════════════
// ЕКСПОРТ ТАЙМЛАПСУ У ФАЙЛ
//
// Запис іде в реальному часі (див. коментар у videoExport.js), тому
// кнопки блокуються, а прогрес показується явно — інакше здається,
// що інтерфейс завис.
// ══════════════════════════════════════════════════════════════
let exporting = false;

function exportUi() {
  return {
    btn: document.getElementById('tl-export'),
    frameBtn: document.getElementById('tl-export-frame'),
    bar: document.getElementById('tl-export-bar'),
    status: document.getElementById('tl-export-status'),
    // Тривалість спільна з плеєром, тому регулятор шукаємо там.
    dur: document.getElementById('tl-speed'),
    res: document.getElementById('tl-export-res'),
  };
}

function setExportStatus(text, kind = '') {
  const { status } = exportUi();
  if (!status) return;
  status.className = `export-status${kind ? ` ${kind}` : ''}`;
  status.innerHTML = kind === 'rec' ? `<span class="rec-dot"></span>${escapeHtml(text)}` : escapeHtml(text);
}

/**
 * Підказка про формат і чесний розмір очікування. Атрибут data-i18n
 * знімаємо: інакше перемикання мови повернуло б статичний опис
 * квадратного кадру поверх живого статусу запису.
 */
function setExportHint() {
  const { status } = exportUi();
  if (!status || exporting) return;
  status.removeAttribute('data-i18n');
  setExportStatus(t('battle.export.hint', { seconds: tl.duration }));
}

function setExportBusy(busy) {
  exporting = busy;
  const { btn, frameBtn, dur, res } = exportUi();
  [btn, frameBtn, dur, res].forEach((el) => {
    if (el) el.disabled = busy;
  });
  if (btn) btn.textContent = busy ? t('battle.export.recordBusy') : t('battle.export.recordBtn');
}

async function doExportVideo() {
  if (exporting || !tl.data) return;
  if (!isExportSupported()) {
    setExportStatus(t('battle.status.noExport'), 'bad');
    snack(t('battle.status.noExportHint'), 'bad');
    return;
  }

  // Плеєр і запис малюють різні полотна, але ділять журнал — хай не
  // конкурують за увагу користувача.
  stopTimelapse();
  const { bar, res } = exportUi();
  const durationSec = tl.duration;
  const height = Number(res?.value) || 1920;

  setExportBusy(true);
  // Запис іде в реальному часі, і тривалість файлу дорівнює обраній —
  // тож секунди очікування тут ті самі, що й у плеєрі.
  setExportStatus(t('battle.export.recordingStatus', { seconds: durationSec }), 'rec');

  try {
    const result = await recordTimelapse({
      data: tl.data,
      durationSec,
      height,
      onProgress: (phase, p, overall) => {
        // Загальний прогрес рахує сам записувач: він єдиний знає,
        // скільки місця в кліпі дісталось титрам.
        const percent = Math.round(overall * 100);
        if (bar) bar.style.width = `${Math.min(100, percent)}%`;
        setExportStatus(
          t('battle.export.phaseProgress', {
            phase: t(`battle.export.phase.${phase}`),
            percent,
          }),
          'rec'
        );
      },
    });

    const name = suggestFilename(tl.data, result.extension);
    downloadBlob(result.blob, name);
    if (bar) bar.style.width = '100%';
    setExportStatus(t('battle.export.done', { name, size: (result.blob.size / 1048576).toFixed(1) }), 'done');
    toast('🎬', t('battle.toast.videoSaved'), name, 'var(--green)');
  } catch (err) {
    setExportStatus(err.message || t('battle.export.failed'), 'bad');
    snack(err.message || t('battle.export.failed'), 'bad');
    if (bar) bar.style.width = '0%';
  } finally {
    setExportBusy(false);
  }
}

async function doExportFrame() {
  if (exporting || !tl.data) return;
  setExportBusy(true);
  setExportStatus(t('battle.export.preparingFrame'));
  try {
    const { res } = exportUi();
    const result = await exportFinalFrame({
      data: tl.data,
      height: Number(res?.value) || 1920,
    });
    const name = suggestFilename(tl.data, result.extension);
    downloadBlob(result.blob, name);
    setExportStatus(t('battle.export.doneFrame', { name }), 'done');
  } catch (err) {
    setExportStatus(err.message || t('battle.export.frameFailed'), 'bad');
  } finally {
    setExportBusy(false);
  }
}

async function openTimelapse(stage = null) {
  if (!bt.event || !state.profile?.clan) {
    snack(t('battle.noCanvas'), 'bad');
    return;
  }
  // За замовчуванням показуємо ту фігуру, яку гравець зараз малює.
  const want = stage || (stage2Ready() ? bt.stage : 1);

  try {
    const clanId = state.profile.clan.id;
    const data = await api.get(
      `/api/battle/timelapse?eventId=${encodeURIComponent(bt.event.id)}&clanId=${encodeURIComponent(clanId)}&stage=${want}`
    );
    tl.data = data.timelapse;
    tl.stage = Number(tl.data.stage) === 2 ? 2 : 1;
    tl.playing = false;
    tl.startClock = 0;
    tl.clock = 0;

    // Оновлюємо розмір полотна таймлапсу
    if (pcTimelapse) {
      pcTimelapse.setSize(tl.data.size);
    }

    // Заголовок
    const subtitleEl = document.getElementById('tl-subtitle');
    if (subtitleEl && tl.data.clan) {
      // Був textContent із емодзі; значок — це розмітка, тому далі innerHTML,
      // і все, що прийшло з сервера, екранується вручну.
      subtitleEl.innerHTML = clanAvatarHtml(tl.data.clan, 20)
        + `<span class="clan-mark-text">${escapeHtml(tl.data.clan.name)} · ${escapeHtml(tl.data.targetName)}</span>`;
      subtitleEl.classList.add('clan-mark');
    }

    // Статистика
    const st = tl.data.finalStats;
    const strokesEl = document.getElementById('tl-strokes');
    const peopleEl = document.getElementById('tl-people');
    const accEl = document.getElementById('tl-accuracy');
    const durEl = document.getElementById('tl-duration');
    if (strokesEl) strokesEl.textContent = tl.data.log.length;
    if (peopleEl) peopleEl.textContent = tl.data.contributors.length;
    if (accEl) accEl.textContent = pct(st?.accuracy || 0);
    if (durEl) durEl.textContent = fmtDuration(tl.data.durationMs);

    setupDurationControls();
    renderTimelapseStages();
    setExportHint();
    tlRender(0);

    show('timelapse-screen');
    // fit після переходу
    if (pcTimelapse) pcTimelapse.fit();

  } catch (err) {
    snack(stage === 2 ? t('battle.timelapse.stageMissing') : err.message, 'bad');
  }
}

// ══════════════════════════════════════════════════════════════
// ГОЛОВНА ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════

export function initBattle() {
  initHosts();
  initCanvases();
  setupRollButton();
  setupTimelapseScreen();
  // Список тривалостей у розмітці свій, історичний — приводимо його до
  // спільного набору одразу, а не при першому відкритті таймлапсу.
  setupDurationControls();

  // Кнопка таймлапсу. Обгортка обовʼязкова: інакше в openTimelapse
  // прилетить об'єкт події замість номера фігури.
  const tlBtn = document.getElementById('b-timelapse-btn');
  if (tlBtn) tlBtn.onclick = () => openTimelapse();

  // Експорт таймлапсу у файл
  const exportBtn = document.getElementById('tl-export');
  if (exportBtn) exportBtn.onclick = doExportVideo;
  const frameBtn = document.getElementById('tl-export-frame');
  if (frameBtn) frameBtn.onclick = doExportFrame;
  // Кажемо одразу, якщо рушій не вміє писати відео, — щоб очікування
  // не обірвалося помилкою вже після натискання.
  if (!isExportSupported()) {
    const hint = document.getElementById('tl-export-status');
    if (hint) {
      hint.removeAttribute('data-i18n');
      hint.textContent = t('battle.status.browserNoVideo');
    }
    if (exportBtn) exportBtn.disabled = true;
  }

  // Зміна période
  const periodSel = document.getElementById('battle-period');
  if (periodSel) {
    periodSel.onchange = () => {
      if (bt.event) {
        // Подія інша — і полотна, і норма кидків, і друга фігура теж.
        bt.stage = 1;
        bt.canChooseBonus = null;
        loadEvent(periodSel.value);
      }
    };
  }

  // Делегування data-goto кнопок (battle-noclan)
  const noclanEl = document.getElementById('battle-noclan');
  if (noclanEl) {
    noclanEl.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.onclick = () => show(btn.dataset.goto);
    });
  }

  onScreen('battle-screen', async () => {
    // Скидаємо тимчасовий стан при відкритті
    bt.dice = null;
    bt.rotated = false;
    bt.hoverR = -1;
    bt.hoverC = -1;

    // Показуємо/ховаємо елементи залежно від наявності клану
    const hasClan = !!state.profile?.clan;
    const noclan = document.getElementById('battle-noclan');
    const play = document.getElementById('battle-play');
    if (noclan) noclan.classList.toggle('hidden', hasClan);
    if (play) play.style.display = hasClan ? '' : 'none';

    if (!hasClan) return;

    // fit() після того як екран став видимим
    if (pcTarget) pcTarget.fit();
    if (pcMain) pcMain.fit();

    // Кубики й кнопку скидаємо ДО завантаження: подія може повернути
    // виданий кидок і вичерпану норму, і затирати їх уже не можна.
    const die1 = document.getElementById('b-die1');
    const die2 = document.getElementById('b-die2');
    if (die1) die1.textContent = '?';
    if (die2) die2.textContent = '?';
    const rectEl = document.getElementById('b-rect');
    if (rectEl) rectEl.textContent = '—';
    const rollBtn = document.getElementById('b-roll');
    if (rollBtn) {
      rollBtn.textContent = t('battle.roll');
      rollBtn.disabled = false;
    }

    const periodSel = document.getElementById('battle-period');
    const period = periodSel?.value || 'weekly';

    // Відписуємось від попередньої підписки
    unsubscribeSocket();
    subscribeSocket();

    await loadEvent(period);
    startStandingsPoll();
    startRollsTicker();
  });

  // При переході на ІНШИЙ екран чистимо таймери
  // Слухаємо navigations через data-goto на шапці
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.screen === 'battle-screen') {
        stopCountdown();
        stopStandingsPoll();
        stopRollsTicker();
        unsubscribeSocket();
        if (bt.cooldownTimer) {
          clearInterval(bt.cooldownTimer);
          bt.cooldownTimer = null;
        }
      }
    });
  });
}
