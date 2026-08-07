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
} from './core.js';
import {
  isExportSupported, recordTimelapse, exportFinalFrame,
  downloadBlob, suggestFilename, setTranslator,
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
};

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

/** Локальний стан таймлапсу. */
const tl = {
  data: null,       // відповідь /api/battle/timelapse
  frameId: null,    // requestAnimationFrame handle
  playing: false,
  startWall: 0,     // performance.now() коли запустили
  startLog: 0,      // логічний час у мс де почали
  speed: 30,        // цільова тривалість у с
};

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ ПОЛОТЕН
// ══════════════════════════════════════════════════════════════
let pcTarget = null;   // PixelCanvas для цілі (#battle-target)
let pcMain = null;     // PixelCanvas для полотна клану (#battle-canvas)
let pcTimelapse = null; // PixelCanvas для таймлапсу (#tl-canvas)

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

/** Малює ціль у #battle-target. */
function drawTarget() {
  if (!pcTarget || !bt.event) return;
  const { target, size } = bt.event;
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

/** Малює полотно клану в #battle-canvas із привидом цілі. */
function drawMain() {
  if (!pcMain || !bt.event || !bt.canvas) return;
  const { target, size } = bt.event;
  const canvas = bt.canvas;
  const palette = target.palette;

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
            const ghostColor = hexA(palette[tIdx], 0.16);
            const { x, y, s } = pc.xy(r, c);
            ctx.fillStyle = ghostColor;
            ctx.fillRect(x, y, s, s);
          }
        } else {
          pc.cellFill(r, c, palette[cIdx]);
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
      const previewColor = palette[col] || '#fff';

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

/** Застосовує результат POST /api/battle/paint до локального стану. */
function applyPaintResult(data) {
  if (!bt.event || !bt.canvas) return;
  const { cell, stats } = data;
  const { r, c, w, h, color } = cell;
  const size = bt.event.size;
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      bt.canvas[(r + dr) * size + (c + dc)] = color;
    }
  }
  updateStats(stats);
  bt.lastCorrect = stats.correct;
  bumpContributor(state.profile?.id, state.profile?.name, data.gain);
  renderContributorList();
  drawMain();
  renderPalette();
  // Перший мазок створює дошку клану, і доти клан відсутній у таблиці.
  // Без цього оновлення гравець не бачить себе в рейтингу до перезаходу.
  scheduleStandingsRefresh();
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
      animateDice(d1, d2);
      updateRectHint();
    } catch (err) {
      if (err.status === 429 && err.payload?.waitMs) {
        const secs = Math.ceil(err.payload.waitMs / 1000);
        if (statusEl) statusEl.textContent = t('battle.status.cooldown', { seconds: secs });
        startCooldown(err.payload.waitMs);
      } else {
        snack(err.message, 'bad');
        rollBtn.disabled = false;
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
    // Повертаємо кнопку після анімації — якщо немає кулдауну
    const rollBtn = document.getElementById('b-roll');
    if (rollBtn && Date.now() >= bt.cooldownUntil) {
      rollBtn.disabled = false;
    }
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
      rollBtn.disabled = false;
      rollBtn.textContent = t('battle.roll');
    } else {
      rollBtn.textContent = t('battle.rollCooldown', { seconds: Math.ceil(remaining / 1000) });
    }
  }, 200);
}

// ══════════════════════════════════════════════════════════════
// ПАЛІТРА
// ══════════════════════════════════════════════════════════════

function renderPalette() {
  const el = document.getElementById('battle-palette');
  if (!el || !bt.event) return;
  const { target } = bt.event;
  const palette = target.palette;
  const pixels = target.pixels;
  const canvas = bt.canvas;
  const size = bt.event.size;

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
    return `
      <div class="lb-row${meClass}">
        <span class="lb-rank${rankClass ? ' ' + rankClass : ''}">${row.rank}</span>
        <div class="lb-name">
          <span>${escapeHtml(c.emoji)} <b>${escapeHtml(c.tag)}</b> ${escapeHtml(c.name)}</span>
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
    if (bt.canvas && bt.event) {
      const { r, c, w, h, color } = cell;
      const size = bt.event.size;
      for (let dr = 0; dr < h; dr++) {
        for (let dc = 0; dc < w; dc++) {
          bt.canvas[(r + dr) * size + (c + dc)] = color;
        }
      }
    }
    // Приріст від чужого мазка сервер не надсилає — рахуємо як різницю
    // вірних клітинок до і після.
    const gain = Math.max(0, (stats?.correct || 0) - bt.lastCorrect);
    updateStats(stats);
    bt.lastCorrect = stats?.correct || bt.lastCorrect;
    if (by && by.id !== state.profile?.id) {
      bumpContributor(by.id, by.name, gain);
      renderContributorList();
    }
    drawMain();
    renderPalette();
    scheduleStandingsRefresh(1500);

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

    drawTarget();
    drawMain();
    renderPalette();
    renderStandings(ev.standings || []);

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

function tlUpdateTrack(logMs) {
  if (!tl.data) return;
  const fillEl = document.getElementById('tl-fill');
  const timeEl = document.getElementById('tl-time');
  const total = tl.data.durationMs || 1;
  const frac = Math.min(1, Math.max(0, logMs / total));
  if (fillEl) fillEl.style.width = `${frac * 100}%`;
  if (timeEl) timeEl.textContent = fmtDuration(logMs);
}

function tlLoop() {
  if (!tl.playing || !tl.data) return;

  const wallNow = performance.now();
  const wallElapsed = wallNow - tl.startWall;
  const speed = tl.speed * 1000;      // мс реального часу = цільова тривалість
  const total = tl.data.durationMs || 1;
  const ratio = total / speed;         // скільки логічних мс = 1 реальний мс

  const logMs = tl.startLog + wallElapsed * ratio;

  if (logMs >= total) {
    tlDrawAtTime(total);
    tlUpdateTrack(total);
    tl.playing = false;
    const playBtn = document.getElementById('tl-play');
    if (playBtn) playBtn.textContent = t('battle.timelapse.play');
    return;
  }

  tlDrawAtTime(logMs);
  tlUpdateTrack(logMs);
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

  // Якщо дійшли до кінця — перемотуємо на початок
  const fillEl = document.getElementById('tl-fill');
  const currentPct = fillEl ? parseFloat(fillEl.style.width || '0') : 0;
  if (currentPct >= 100) {
    tlDrawAtTime(0);
    tlUpdateTrack(0);
    tl.startLog = 0;
  } else {
    // Відновлюємо з поточної позиції
    const total = tl.data.durationMs || 1;
    tl.startLog = (currentPct / 100) * total;
  }

  tl.startWall = performance.now();
  tl.playing = true;
  if (playBtn) playBtn.textContent = t('battle.timelapse.pause');
  tl.frameId = requestAnimationFrame(tlLoop);
}

function setupTimelapseScreen() {
  onScreen('timelapse-screen', async () => {
    stopTimelapse();
    if (pcTimelapse) {
      pcTimelapse.fit();
    }

    const playBtn = document.getElementById('tl-play');
    const trackEl = document.getElementById('tl-track');
    const speedEl = document.getElementById('tl-speed');

    if (playBtn) {
      playBtn.onclick = tlPlay;
    }

    if (speedEl) {
      speedEl.onchange = () => {
        tl.speed = Number(speedEl.value) || 30;
        // При зміні швидкості перемотуємо і зупиняємо
        stopTimelapse();
        if (playBtn) playBtn.textContent = t('battle.timelapse.play');
      };
    }

    if (trackEl) {
      trackEl.onclick = (e) => {
        if (!tl.data) return;
        const box = trackEl.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
        const logMs = frac * (tl.data.durationMs || 1);

        stopTimelapse();
        if (playBtn) playBtn.textContent = t('battle.timelapse.play');

        tl.startLog = logMs;
        tlDrawAtTime(logMs);
        tlUpdateTrack(logMs);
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
    dur: document.getElementById('tl-export-dur'),
    res: document.getElementById('tl-export-res'),
  };
}

function setExportStatus(text, kind = '') {
  const { status } = exportUi();
  if (!status) return;
  status.className = `export-status${kind ? ` ${kind}` : ''}`;
  status.innerHTML = kind === 'rec' ? `<span class="rec-dot"></span>${escapeHtml(text)}` : escapeHtml(text);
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
  const { bar, dur, res } = exportUi();
  const durationSec = Number(dur?.value || 20);
  const resolution = Number(res?.value || 1080);
  const totalSec = durationSec + 4; // титри + фінал

  setExportBusy(true);
  setExportStatus(t('battle.export.recordingStatus', { seconds: totalSec }), 'rec');

  try {
    const result = await recordTimelapse({
      data: tl.data,
      durationSec,
      resolution,
      onProgress: (phase, p) => {
        // Загальний прогрес по всьому кліпу, а не по фазі.
        const weights = { intro: [0, 1.6 / totalSec], build: [1.6 / totalSec, durationSec / totalSec], outro: [(1.6 + durationSec) / totalSec, 2.6 / totalSec] };
        const [base, span] = weights[phase] || [0, 1];
        const percent = Math.round((base + span * p) * 100);
        if (bar) bar.style.width = `${Math.min(100, (base + span * p) * 100)}%`;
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
      resolution: Number(res?.value || 1080),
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

async function openTimelapse() {
  if (!bt.event || !state.profile?.clan) {
    snack(t('battle.noCanvas'), 'bad');
    return;
  }

  try {
    const clanId = state.profile.clan.id;
    const data = await api.get(`/api/battle/timelapse?eventId=${encodeURIComponent(bt.event.id)}&clanId=${encodeURIComponent(clanId)}`);
    tl.data = data.timelapse;
    tl.playing = false;
    tl.startLog = 0;
    tl.speed = Number(document.getElementById('tl-speed')?.value || 30);

    // Оновлюємо розмір полотна таймлапсу
    if (pcTimelapse) {
      pcTimelapse.setSize(tl.data.size);
    }

    // Заголовок
    const subtitleEl = document.getElementById('tl-subtitle');
    if (subtitleEl && tl.data.clan) {
      subtitleEl.textContent = `${tl.data.clan.emoji} ${tl.data.clan.name} · ${tl.data.targetName}`;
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

    // Скидаємо трек і малюємо початковий стан
    const fillEl = document.getElementById('tl-fill');
    const timeEl = document.getElementById('tl-time');
    if (fillEl) fillEl.style.width = '0%';
    if (timeEl) timeEl.textContent = fmtDuration(0);

    tlDrawAtTime(0);

    show('timelapse-screen');
    // fit після переходу
    if (pcTimelapse) pcTimelapse.fit();

  } catch (err) {
    snack(err.message, 'bad');
  }
}

// ══════════════════════════════════════════════════════════════
// ГОЛОВНА ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════

export function initBattle() {
  initCanvases();
  setupRollButton();
  setupTimelapseScreen();

  // Кнопка таймлапсу
  const tlBtn = document.getElementById('b-timelapse-btn');
  if (tlBtn) tlBtn.onclick = openTimelapse;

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
      hint.textContent = t('battle.status.browserNoVideo');
    }
    if (exportBtn) exportBtn.disabled = true;
  }

  // Зміна période
  const periodSel = document.getElementById('battle-period');
  if (periodSel) {
    periodSel.onchange = () => {
      if (bt.event) {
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

    const periodSel = document.getElementById('battle-period');
    const period = periodSel?.value || 'weekly';

    // Відписуємось від попередньої підписки
    unsubscribeSocket();
    subscribeSocket();

    await loadEvent(period);
    startStandingsPoll();

    // Скидаємо кнопку кидку
    const rollBtn = document.getElementById('b-roll');
    if (rollBtn) {
      rollBtn.textContent = t('battle.roll');
      rollBtn.disabled = false;
    }
    const die1 = document.getElementById('b-die1');
    const die2 = document.getElementById('b-die2');
    if (die1) die1.textContent = '?';
    if (die2) die2.textContent = '?';
    const rectEl = document.getElementById('b-rect');
    if (rectEl) rectEl.textContent = '—';
  });

  // При переході на ІНШИЙ екран чистимо таймери
  // Слухаємо navigations через data-goto на шапці
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.screen === 'battle-screen') {
        stopCountdown();
        stopStandingsPoll();
        unsubscribeSocket();
        if (bt.cooldownTimer) {
          clearInterval(bt.cooldownTimer);
          bt.cooldownTimer = null;
        }
      }
    });
  });
}
