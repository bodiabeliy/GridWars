/**
 * ЩОДЕННИЙ ВИКЛИК — головний режим.
 *
 * Гравець бачить усі 10 кидків наперед і викладає ними pixel-art силует.
 * Тому це не гра на удачу, а головоломка: можна планувати, скасовувати,
 * починати спочатку — доки не знайдеш найкраще замощення.
 *
 * Бал рахується локально для миттєвого відгуку, але остаточне слово
 * завжди за сервером: він переграє ходи в себе й рахує сам.
 */

import {
  api, state, show, onScreen, registerCanvas, PixelCanvas,
  snack, toast, escapeHtml, setProfile, fmtClock, animateNumber, hexA,
} from './core.js';
import { t } from './i18n.js';

// ── Кольори режиму.
// Силует має читатися з першого погляду: різниця між ним і порожнім полем —
// головна візуальна підказка режиму, тож контраст тут навмисно помітний.
const C_TARGET = '#3a3468';   // силует, який треба накрити
const C_EMPTY = '#131222';    // поле поза силуетом
const C_FILL = '#00c2a8';     // вдале покриття
const C_OVER = '#e94560';     // виліз за контур
const C_MINE = '#ff4d4d';
const C_BLOCK = '#ffd700';

const ZONE_MINE = 1;
const ZONE_BLOCK = 2;

// ── Ваги мають збігатися з src/daily.js. Локальний підрахунок потрібен
//    лише для миттєвого відгуку — сервер усе одно перерахує.
const SCORE = {
  perCovered: 100,
  perOverflow: -45,
  perBlock: 150,
  perMine: -200,
  perRollArea: 5,
  completionCurve: 1200,
  perfectBonus: 2500,
  skipPenalty: -30,
};

// ══════════════════════════════════════════════════════════════
// СТАН ЕКРАНА
// ══════════════════════════════════════════════════════════════
const D = {
  puzzle: null,
  grid: null,        // Int8Array: -1 порожньо, інакше індекс ходу
  moves: [],         // [{ roll, r, c, rot, w, h, cells:[idx] }]
  activeRoll: 0,     // який кидок зараз ставимо
  rot: false,
  preview: null,
  pc: null,
  submitted: false,
  bestScore: null,
  countdownTimer: null,
};

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════
export function initDaily() {
  const canvas = document.getElementById('daily-canvas');
  D.pc = registerCanvas(new PixelCanvas(canvas, { size: 16, gap: 1, minCell: 12, maxCell: 30 }));
  D.pc.setDraw(drawBoard);
  D.pc.onHover(onHover);
  D.pc.onLeave(() => { D.preview = null; D.pc.draw(); });
  D.pc.onPick(onPick);

  document.getElementById('d-rotate').addEventListener('click', () => {
    D.rot = !D.rot;
    if (D.pc.hoverRC) onHover(D.pc.hoverRC.r, D.pc.hoverRC.c);
    else D.pc.draw();
    renderRolls();
  });
  document.getElementById('d-undo').addEventListener('click', undo);
  document.getElementById('d-reset').addEventListener('click', reset);
  document.getElementById('d-submit').addEventListener('click', submit);

  // Клавіатура — для гри з ноутбука це помітно швидше за миші.
  document.addEventListener('keydown', (e) => {
    if (state.screen !== 'daily-screen') return;
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'r' || e.key === 'R' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      document.getElementById('d-rotate').click();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
      e.preventDefault();
      undo();
    }
  });

  onScreen('daily-screen', load);
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ
// ══════════════════════════════════════════════════════════════
async function load() {
  try {
    const data = await api.get('/api/daily');
    D.puzzle = data.puzzle;
    if (data.profile) setProfile(data.profile);

    // Якщо сьогодні вже грали — показуємо результат, але дозволяємо
    // перегравати: залік іде за найкращою спробою.
    const mine = data.leaderboard?.you;
    D.bestScore = mine ? mine.score : null;
    D.submitted = !!mine;

    resetBoard();
    D.pc.setSize(D.puzzle.size);
    D.pc.fit();

    document.getElementById('daily-subtitle').textContent =
      t('daily.subtitle', { artName: D.puzzle.artName, dateKey: D.puzzle.dateKey });
    document.getElementById('d-target').textContent = D.puzzle.targetCells;
    document.getElementById('d-budget').textContent = D.puzzle.budget;

    renderRolls();
    renderStats();
    renderLeaderboard(data.leaderboard);
    startCountdown();

    if (D.submitted) {
      setStatus(t('daily.status.todayResult', { score: D.bestScore }), 'ok');
    } else {
      setStatus(t('daily.status.intro'), '');
    }
  } catch (err) {
    snack(err.message, 'bad');
  }
}

function resetBoard() {
  const n = D.puzzle.size * D.puzzle.size;
  D.grid = new Int8Array(n).fill(-1);
  D.moves = [];
  D.activeRoll = 0;
  D.rot = false;
  D.preview = null;
}

// ══════════════════════════════════════════════════════════════
// ЧЕРГА КИДКІВ
// ══════════════════════════════════════════════════════════════
function usedRolls() {
  return new Set(D.moves.map((m) => m.roll));
}

function renderRolls() {
  const box = document.getElementById('d-rolls');
  const used = usedRolls();
  box.innerHTML = '';

  D.puzzle.rolls.forEach(([d1, d2], i) => {
    const chip = document.createElement('div');
    const isUsed = used.has(i);
    chip.className = `roll-chip${isUsed ? ' used' : ''}${i === D.activeRoll && !isUsed ? ' current' : ''}`;
    const w = D.rot ? d1 : d2;
    const h = D.rot ? d2 : d1;
    const dims = i === D.activeRoll && !isUsed ? `${w}×${h}` : `${d1}×${d2}`;
    chip.innerHTML = `
      <span class="rc-idx">${i + 1}</span>
      <div class="rc-dims">${dims}</div>
      <div class="rc-area">${d1 * d2} ${t('common.cells')}</div>`;
    if (!isUsed) {
      chip.addEventListener('click', () => {
        D.activeRoll = i;
        D.preview = null;
        renderRolls();
        D.pc.draw();
      });
    }
    box.appendChild(chip);
  });
}

/** Наступний невикористаний кидок після поточного. */
function advanceRoll() {
  const used = usedRolls();
  for (let i = 0; i < D.puzzle.rolls.length; i++) {
    const idx = (D.activeRoll + i) % D.puzzle.rolls.length;
    if (!used.has(idx)) {
      D.activeRoll = idx;
      return true;
    }
  }
  return false;
}

function currentDims() {
  const [d1, d2] = D.puzzle.rolls[D.activeRoll];
  return { w: D.rot ? d1 : d2, h: D.rot ? d2 : d1 };
}

// ══════════════════════════════════════════════════════════════
// ВЗАЄМОДІЯ З ПОЛЕМ
// ══════════════════════════════════════════════════════════════
function canPlaceAt(r, c, w, h) {
  const size = D.puzzle.size;
  if (r < 0 || c < 0 || r + h > size || c + w > size) return false;
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      if (D.grid[(r + dr) * size + (c + dc)] >= 0) return false;
    }
  }
  return true;
}

function onHover(r, c) {
  if (usedRolls().has(D.activeRoll)) {
    D.preview = null;
    D.pc.draw();
    return;
  }
  const { w, h } = currentDims();
  const size = D.puzzle.size;
  // Центруємо прямокутник на курсорі й підтискаємо в межі поля —
  // інакше біля країв ставити незручно.
  let ar = r - Math.floor(h / 2);
  let ac = c - Math.floor(w / 2);
  ar = Math.max(0, Math.min(size - h, ar));
  ac = Math.max(0, Math.min(size - w, ac));
  D.preview = { r: ar, c: ac, w, h, valid: canPlaceAt(ar, ac, w, h) };
  D.pc.draw();
}

function onPick() {
  if (!D.preview || !D.preview.valid) {
    setStatus(t('daily.status.cannotPlace'), 'warn');
    return;
  }
  place(D.preview.r, D.preview.c, D.preview.w, D.preview.h);
}

function place(r, c, w, h) {
  const size = D.puzzle.size;
  const cells = [];
  const moveIdx = D.moves.length;
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      const idx = (r + dr) * size + (c + dc);
      D.grid[idx] = moveIdx;
      cells.push(idx);
    }
  }
  D.moves.push({ roll: D.activeRoll, r, c, rot: D.rot, w, h, cells });

  // Підказки про влучання в зони — миттєвий зворотний звʼязок.
  let mines = 0;
  let blocks = 0;
  cells.forEach((i) => {
    if (D.puzzle.zones[i] === ZONE_MINE) mines++;
    if (D.puzzle.zones[i] === ZONE_BLOCK) blocks++;
  });
  if (mines) toast('💣', t('daily.toast.mineTitle'), t('daily.toast.minePts', { pts: mines * 200 }), 'var(--mine)');
  else if (blocks) toast('⭐', t('daily.toast.blockTitle'), t('daily.toast.blockPts', { pts: blocks * 150 }), 'var(--block)');

  D.preview = null;
  const more = advanceRoll();
  renderRolls();
  renderStats();
  D.pc.draw();

  if (!more) setStatus(t('daily.status.allRollsUsed'), 'ok');
}

function undo() {
  const last = D.moves.pop();
  if (!last) return;
  last.cells.forEach((i) => { D.grid[i] = -1; });
  D.activeRoll = last.roll;
  D.rot = last.rot;
  D.preview = null;
  renderRolls();
  renderStats();
  D.pc.draw();
  setStatus(t('daily.status.undone'), '');
}

function reset() {
  resetBoard();
  renderRolls();
  renderStats();
  D.pc.draw();
  setStatus(t('daily.status.reset'), '');
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ
// ══════════════════════════════════════════════════════════════
function drawBoard(ctx, pc) {
  if (!D.puzzle) return;
  const size = D.puzzle.size;
  const { mask, zones } = D.puzzle;

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const idx = r * size + c;
      const filled = D.grid[idx] >= 0;
      const inTarget = mask[idx] === 1;

      let color;
      if (filled) color = inTarget ? C_FILL : C_OVER;
      else color = inTarget ? C_TARGET : C_EMPTY;
      pc.cellFill(r, c, color, { shade: filled });

      // Контур силуету на порожніх клітинках — видно, що саме накривати.
      if (!filled && inTarget) {
        pc.cellOutline(r, c, 'rgba(124,92,191,.5)', 1);
      }

      // Зони показуємо крапкою: під заповненою клітинкою вона теж
      // лишається видимою, щоб було ясно, за що нарахували чи зняли.
      const zone = zones[idx];
      if (zone) {
        const { x, y, s } = pc.xy(r, c);
        ctx.beginPath();
        ctx.arc(x + s / 2, y + s / 2, Math.max(2, s * 0.2), 0, Math.PI * 2);
        ctx.fillStyle = zone === ZONE_MINE ? C_MINE : C_BLOCK;
        ctx.fill();
        if (filled) {
          ctx.strokeStyle = 'rgba(0,0,0,.55)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }
  }

  // Превʼю поточного прямокутника.
  if (D.preview) {
    const { r, c, w, h, valid } = D.preview;
    for (let dr = 0; dr < h; dr++) {
      for (let dc = 0; dc < w; dc++) {
        const pr = r + dr;
        const pc2 = c + dc;
        if (!pc.inside(pr, pc2)) continue;
        const idx = pr * size + pc2;
        const { x, y, s } = pc.xy(pr, pc2);
        // Підсвічуємо різним відтінком те, що влучає в силует,
        // і те, що вилізе за контур — помилку видно ще до кліку.
        const good = valid && mask[idx] === 1;
        ctx.fillStyle = valid
          ? hexA(good ? C_FILL : C_OVER, good ? 0.5 : 0.34)
          : 'rgba(255,60,60,.28)';
        ctx.fillRect(x, y, s, s);
        ctx.strokeStyle = valid ? (good ? C_FILL : C_OVER) : '#f44';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x + 0.75, y + 0.75, s - 1.5, s - 1.5);
      }
    }
  }
}

// ══════════════════════════════════════════════════════════════
// ПІДРАХУНОК (локальне дзеркало серверної формули)
// ══════════════════════════════════════════════════════════════
function evaluate() {
  const { mask, zones, targetCells, rolls } = D.puzzle;
  let covered = 0;
  let overflow = 0;
  let blocks = 0;
  let mines = 0;
  let usedArea = 0;

  for (let i = 0; i < D.grid.length; i++) {
    if (D.grid[i] < 0) continue;
    if (mask[i]) covered++;
    else overflow++;
    if (zones[i] === ZONE_MINE) mines++;
    if (zones[i] === ZONE_BLOCK) blocks++;
  }
  D.moves.forEach((m) => { usedArea += m.w * m.h; });

  const skipped = rolls.length - D.moves.length;
  const coverage = targetCells ? covered / targetCells : 0;
  const perfect = covered === targetCells && overflow === 0;

  const parts = {
    coveredPts: covered * SCORE.perCovered,
    overflowPts: overflow * SCORE.perOverflow,
    blockPts: blocks * SCORE.perBlock,
    minePts: mines * SCORE.perMine,
    rollPts: usedArea * SCORE.perRollArea,
    completionPts: Math.round(coverage * SCORE.completionCurve),
    perfectPts: perfect ? SCORE.perfectBonus : 0,
    skipPts: skipped * SCORE.skipPenalty,
  };
  const score = Math.max(0, Object.values(parts).reduce((a, b) => a + b, 0));

  return { covered, overflow, blocks, mines, usedArea, skipped, coverage, perfect, parts, score };
}

function renderStats() {
  const e = evaluate();
  document.getElementById('d-covered').textContent = e.covered;
  document.getElementById('d-overflow').textContent = e.overflow;
  document.getElementById('d-blocks').textContent = e.blocks;
  document.getElementById('d-mines').textContent = e.mines;
  document.getElementById('d-coverage').textContent = `${Math.round(e.coverage * 100)}%`;
  document.getElementById('d-progress').style.width = `${Math.min(100, e.coverage * 100)}%`;

  const rows = [
    [t('daily.score.covered'),    e.parts.coveredPts,    `${e.covered} ${t('common.cells')}`],
    [t('daily.score.overflow'),   e.parts.overflowPts,   `${e.overflow} ${t('common.cells')}`],
    [t('daily.score.blocks'),     e.parts.blockPts,      `${e.blocks} ${t('common.pcs')}`],
    [t('daily.score.mines'),      e.parts.minePts,       `${e.mines} ${t('common.pcs')}`],
    [t('daily.score.usedArea'),   e.parts.rollPts,       `${e.usedArea} ${t('common.cells')}`],
    [t('daily.score.completion'), e.parts.completionPts, `${Math.round(e.coverage * 100)}%`],
    [t('daily.score.skipped'),    e.parts.skipPts,       `${e.skipped} ${t('common.pcs')}`],
  ];
  if (e.perfect) rows.push([t('daily.score.perfect'), e.parts.perfectPts, '🎯']);

  const html = rows
    .filter(([, v]) => v !== 0)
    .map(([label, v, note]) => {
      const cls = v > 0 ? 'pos' : 'neg';
      return `<div class="score-line ${cls}">
        <span>${label} <span class="muted tiny">${note}</span></span>
        <b>${v > 0 ? '+' : ''}${v}</b></div>`;
    })
    .join('');

  document.getElementById('d-score-lines').innerHTML =
    (html || `<div class="small muted">${t('daily.score.empty')}</div>`) +
    `<div class="score-line total"><span>${t('common.total')}</span><b id="d-total">0</b></div>`;

  animateNumber(document.getElementById('d-total'), e.score, 400);
}

// ══════════════════════════════════════════════════════════════
// НАДСИЛАННЯ
// ══════════════════════════════════════════════════════════════
async function submit() {
  if (!D.moves.length) {
    setStatus(t('daily.status.noMoves'), 'warn');
    return;
  }
  const btn = document.getElementById('d-submit');
  btn.disabled = true;
  try {
    const payload = D.moves.map((m) => ({ roll: m.roll, r: m.r, c: m.c, rot: m.rot }));
    const res = await api.post('/api/daily/submit', {
      dateKey: D.puzzle.dateKey,
      moves: payload,
    });
    if (res.profile) setProfile(res.profile);
    D.submitted = true;
    D.bestScore = res.best;

    if (res.improved) {
      const rank = res.leaderboard?.you?.rank;
      toast(
        res.breakdown.perfect ? '🎯' : '✅',
        t('daily.toast.scoreTitle', { score: res.score }),
        rank
          ? t('daily.toast.rankDetail', { rank, total: res.leaderboard.you.total })
          : t('daily.toast.accepted'),
        'var(--green)'
      );
      setStatus(t('daily.status.accepted', { score: res.score }), 'ok');
    } else {
      setStatus(t('daily.status.notImproved', { best: res.best }), 'warn');
    }
    renderLeaderboard(res.leaderboard);
  } catch (err) {
    snack(err.message, 'bad');
    setStatus(err.message, 'bad');
  } finally {
    btn.disabled = false;
  }
}

// ══════════════════════════════════════════════════════════════
// ТАБЛИЦЯ ЛІДЕРІВ
// ══════════════════════════════════════════════════════════════
function renderLeaderboard(lb) {
  const box = document.getElementById('d-leaderboard');
  const totalEl = document.getElementById('d-lb-total');
  if (!lb || !lb.top?.length) {
    box.innerHTML = `<div class="empty-state"><span class="es-icon">🏁</span>${t('daily.leaderboard.empty')}</div>`;
    totalEl.textContent = '';
    return;
  }
  totalEl.textContent = t('daily.leaderboard.playerCount', { count: lb.total });

  const medal = ['gold', 'silver', 'bronze'];
  const me = state.profile?.id;
  let html = lb.top
    .map((row) => {
      const cls = [row.rank <= 3 ? medal[row.rank - 1] : '', row.profileId === me ? 'me' : '']
        .filter(Boolean)
        .join(' ');
      const clan = row.clanTag ? `<span class="lb-tag">${row.clanEmoji || ''} ${escapeHtml(row.clanTag)}</span>` : '';
      const perfect = row.perfect ? ' 🎯' : '';
      return `<div class="lb-row ${cls}">
        <span class="lb-rank">${row.rank}</span>
        <span class="lb-name">${escapeHtml(row.name)}${perfect}</span>
        ${clan}
        <span class="lb-score">${row.score}</span>
      </div>`;
    })
    .join('');

  // Якщо гравець не потрапив у видиму частину — показуємо його окремо внизу.
  if (lb.you && !lb.top.some((r) => r.profileId === me)) {
    html += `<div class="lb-row me" style="margin-top:6px">
      <span class="lb-rank">${lb.you.rank}</span>
      <span class="lb-name">${escapeHtml(lb.you.name)}</span>
      <span class="lb-sub">${t('daily.leaderboard.topPercent', { percent: 100 - lb.you.percentile + 1 })}</span>
      <span class="lb-score">${lb.you.score}</span>
    </div>`;
  }
  box.innerHTML = html;
}

// ══════════════════════════════════════════════════════════════
// ЗВОРОТНИЙ ВІДЛІК ДО ОНОВЛЕННЯ
// ══════════════════════════════════════════════════════════════
function startCountdown() {
  if (D.countdownTimer) clearInterval(D.countdownTimer);
  const el = document.getElementById('daily-countdown');
  const tick = () => {
    if (state.screen !== 'daily-screen') {
      clearInterval(D.countdownTimer);
      D.countdownTimer = null;
      return;
    }
    const left = D.puzzle.resetsAt - Date.now();
    if (left <= 0) {
      el.textContent = t('daily.countdown.updating');
      clearInterval(D.countdownTimer);
      D.countdownTimer = null;
      load();
      return;
    }
    el.textContent = fmtClock(left);
  };
  tick();
  D.countdownTimer = setInterval(tick, 1000);
}

// ══════════════════════════════════════════════════════════════
// ДРІБНИЦІ
// ══════════════════════════════════════════════════════════════
function setStatus(text, kind) {
  const el = document.getElementById('d-status');
  el.textContent = text;
  el.className = `status-msg${kind ? ` ${kind}` : ''}`;
}

/** Короткий підсумок для картки на хабі. */
export async function dailyTeaser() {
  try {
    const data = await api.get('/api/daily');
    return {
      artName: data.puzzle.artName,
      targetCells: data.puzzle.targetCells,
      players: data.leaderboard?.total || 0,
      played: !!data.leaderboard?.you,
      yourScore: data.leaderboard?.you?.score || null,
      yourRank: data.leaderboard?.you?.rank || null,
    };
  } catch {
    return null;
  }
}
