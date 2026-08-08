'use strict';
/**
 * Спільні правила гри, які використовують усі режими.
 *
 * Логіка PvP винесена сюди без змін у поведінці — режим "Мультиплеєр"
 * має працювати рівно так, як працював до розширення.
 */

const BONUS_MINE = 'mine';
const BONUS_BLOCK = 'block';

// ═══════════════════════════════════════════════════════════════
// ГЕНЕРАЦІЯ ПОЛЯ
// ═══════════════════════════════════════════════════════════════
function calcGridSide(nP, nR) {
  const needed = nP * nR * 14 * 1.7;
  let side = Math.ceil(Math.sqrt(needed));
  if (side % 2 === 0) side++;
  return Math.max(20, side);
}

function calcBonusCount(side, nP) {
  return Math.max(4, Math.floor(((side * side) / 36) * nP));
}

/**
 * Бонусні зони. rnd — функція [0,1); за замовчуванням Math.random,
 * але "Щоденний виклик" передає детермінований PRNG, щоб поле
 * було ідентичним у всіх гравців світу.
 */
function generateBonusZones(side, nP, rnd = Math.random) {
  const total = calcBonusCount(side, nP);
  const mines = Math.round(total * 0.66);
  const placed = new Set();
  const result = {};
  let m = 0;
  let guard = 0;
  while (Object.keys(result).length < total && guard++ < total * 200) {
    const idx = Math.floor(rnd() * side * side);
    if (placed.has(idx)) continue;
    placed.add(idx);
    result[idx] = m < mines ? BONUS_MINE : BONUS_BLOCK;
    if (m < mines) m++;
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════
// ПРАВИЛА РОЗМІЩЕННЯ
// ═══════════════════════════════════════════════════════════════

/**
 * PvP-правило: прямокутник не перетинає зайняті клітинки і не торкається
 * території ІНШИХ гравців (свою — можна).
 */
function canPlace(grid, side, r, c, w, h, playerIdx) {
  if (!Number.isInteger(r) || !Number.isInteger(c)) return false;
  if (r < 0 || c < 0 || r + h > side || c + w > side) return false;
  for (let dr = -1; dr <= h; dr++) {
    for (let dc = -1; dc <= w; dc++) {
      const pr = r + dr;
      const pc = c + dc;
      if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
      const idx = pr * side + pc;
      const inRect = dr >= 0 && dr < h && dc >= 0 && dc < w;
      if (inRect) {
        if (grid[idx] >= 0) return false;
      } else {
        const owner = grid[idx];
        if (owner >= 0 && owner !== playerIdx) return false;
      }
    }
  }
  return true;
}

/**
 * Соло-правило для "Щоденного виклику": суперників немає, тому
 * обмеження лише одне — не накладатися на вже викладене.
 * Це перетворює режим на чисту задачу замощення.
 */
function canPlaceSolo(grid, side, r, c, w, h) {
  if (!Number.isInteger(r) || !Number.isInteger(c)) return false;
  if (r < 0 || c < 0 || r + h > side || c + w > side) return false;
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      if (grid[(r + dr) * side + (c + dc)] >= 0) return false;
    }
  }
  return true;
}

// ═══════════════════════════════════════════════════════════════
// ЗАСТОСУВАННЯ ХОДУ (PvP)
// ═══════════════════════════════════════════════════════════════
function applyPlacement(gs, playerIdx, r, c, w, h) {
  const { grid, bonusMap, side, scores, cells } = gs;
  const basePts = gs.dice[0] * gs.dice[1];
  const placed = [];
  let hitMine = false;
  let hitBlock = false;

  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      const idx = (r + dr) * side + (c + dc);
      placed.push(idx);
      if (bonusMap[idx] === BONUS_MINE) hitMine = true;
      if (bonusMap[idx] === BONUS_BLOCK) hitBlock = true;
    }
  }

  placed.forEach((idx) => {
    grid[idx] = playerIdx;
    delete bonusMap[idx];
  });

  let finalCells = w * h;
  let finalPts = basePts;
  let event = null;

  if (hitMine && hitBlock) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach((idx) => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts = basePts - 10;
    event = { type: 'both', destroyed: placed.slice(-n) };
  } else if (hitMine) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach((idx) => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts = basePts - 10;
    event = { type: 'mine', destroyed: placed.slice(-n) };
  } else if (hitBlock) {
    let extra = 0;
    for (let dr = -1; dr <= h; dr++) {
      for (let dc = -1; dc <= w; dc++) {
        const isBorder = dr === -1 || dr === h || dc === -1 || dc === w;
        if (!isBorder) continue;
        const pr = r + dr;
        const pc = c + dc;
        if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
        const idx = pr * side + pc;
        if (grid[idx] === -1) {
          let ok = true;
          for (let er = -1; er <= 1 && ok; er++) {
            for (let ec = -1; ec <= 1 && ok; ec++) {
              if (pr + er < 0 || pr + er >= side || pc + ec < 0 || pc + ec >= side) continue;
              const ni = (pr + er) * side + (pc + ec);
              if (grid[ni] >= 0 && grid[ni] !== playerIdx) ok = false;
            }
          }
          if (ok) {
            grid[idx] = playerIdx;
            delete bonusMap[idx];
            extra++;
          }
        }
      }
    }
    finalCells = w * h + extra;
    finalPts = basePts + 5;
    event = { type: 'block', extra };
  }

  scores[playerIdx] += finalPts;
  cells[playerIdx] = (cells[playerIdx] || 0) + finalCells;
  gs.history[playerIdx].push(finalPts);

  return { finalPts, finalCells, event, placed };
}

// ═══════════════════════════════════════════════════════════════
// БОТ
// ═══════════════════════════════════════════════════════════════
/**
 * Хід бота.
 *
 * Останній параметр — джерело випадковості, як і в generateBonusZones.
 * Причина не косметична: гру з ботом тепер можна грати офлайн у браузері,
 * а сервер потім переграє її для перевірки. З Math.random() всередині
 * переграти неможливо — сервер отримав би інші ходи бота й відхилив
 * чесний матч. Із заданим генератором обидві сторони рахують однаково.
 */
function findBestMove(grid, side, d1, d2, playerIdx, rnd = Math.random) {
  let best = null;
  let bestScore = -Infinity;
  const orientations = d1 !== d2 ? [[d1, d2], [d2, d1]] : [[d1, d2]];

  for (const [h, w] of orientations) {
    for (let r = 0; r <= side - h; r++) {
      for (let c = 0; c <= side - w; c++) {
        if (!canPlace(grid, side, r, c, w, h, playerIdx)) continue;
        let score = d1 * d2;
        for (let dr = -1; dr <= h; dr++) {
          for (let dc = -1; dc <= w; dc++) {
            const pr = r + dr;
            const pc = c + dc;
            if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
            const inRect = dr >= 0 && dr < h && dc >= 0 && dc < w;
            if (!inRect && grid[pr * side + pc] === playerIdx) score += 3;
          }
        }
        const cx = c + w / 2 - side / 2;
        const cy = r + h / 2 - side / 2;
        score -= (Math.abs(cx) + Math.abs(cy)) * 0.1;
        score += rnd() * 2;
        if (score > bestScore) {
          bestScore = score;
          best = { r, c, w, h };
        }
      }
    }
  }
  return best;
}

/** Чи існує взагалі хоч одне легальне розміщення? Потрібно для авто-пропуску. */
function hasAnyPlacement(grid, side, d1, d2, playerIdx, solo = false) {
  const orientations = d1 !== d2 ? [[d1, d2], [d2, d1]] : [[d1, d2]];
  const check = solo
    ? (r, c, w, h) => canPlaceSolo(grid, side, r, c, w, h)
    : (r, c, w, h) => canPlace(grid, side, r, c, w, h, playerIdx);
  for (const [h, w] of orientations) {
    for (let r = 0; r <= side - h; r++) {
      for (let c = 0; c <= side - w; c++) {
        if (check(r, c, w, h)) return true;
      }
    }
  }
  return false;
}

module.exports = {
  BONUS_MINE,
  BONUS_BLOCK,
  calcGridSide,
  calcBonusCount,
  generateBonusZones,
  canPlace,
  canPlaceSolo,
  applyPlacement,
  findBestMove,
  hasAnyPlacement,
};
