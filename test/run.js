'use strict';
/**
 * Тести ігрових рушіїв.
 * Запуск: npm test   (не потребує express/ws — перевіряються чисті модулі)
 */

process.env.PLOSHA_DATA_DIR = process.env.PLOSHA_DATA_DIR || '/tmp/plosha-test-run';
require('fs').rmSync(process.env.PLOSHA_DATA_DIR, { recursive: true, force: true });

const assert = require('assert');
const { createRng } = require('../src/rng');
const pixelArt = require('../src/pixelArt');
const gameCore = require('../src/gameCore');
const store = require('../src/store');
const profiles = require('../src/profiles');
const clans = require('../src/clans');
const daily = require('../src/daily');
const rankings = require('../src/rankings');
const battle = require('../src/pixelBattle');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  ❌ ${name}\n     ${err.message}`);
  }
}

function section(title) {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

// ═══════════════════════════════════════════════════════════════
section('RNG — детермінізм');

test('однаковий ключ дає однакову послідовність', () => {
  const a = createRng('test-key');
  const b = createRng('test-key');
  for (let i = 0; i < 100; i++) assert.strictEqual(a.float(), b.float());
});

test('різні ключі дають різні послідовності', () => {
  const a = createRng('key-a');
  const b = createRng('key-b');
  assert.notStrictEqual(a.float(), b.float());
});

test('int() тримається меж', () => {
  const rng = createRng('bounds');
  for (let i = 0; i < 1000; i++) {
    const v = rng.int(3, 7);
    assert.ok(v >= 3 && v <= 7, `значення поза межами: ${v}`);
  }
});

test('shuffle не мутує вхідний масив', () => {
  const src = [1, 2, 3, 4, 5];
  createRng('sh').shuffle(src);
  assert.deepStrictEqual(src, [1, 2, 3, 4, 5]);
});

// ═══════════════════════════════════════════════════════════════
section('Pixel art');

test('усі спрайти прямокутні й мають повну палітру', () => {
  for (const s of pixelArt.SPRITES) {
    assert.ok(s.width > 0 && s.height > 0, `${s.id}: нульовий розмір`);
    s.rows.forEach((r) => assert.strictEqual(r.length, s.width, `${s.id}: рваний рядок`));
  }
});

test('силует детермінований', () => {
  const a = pixelArt.generateSilhouette('2026-01-01', { size: 16, maxCells: 150 });
  const b = pixelArt.generateSilhouette('2026-01-01', { size: 16, maxCells: 150 });
  assert.strictEqual(a.spriteId, b.spriteId);
  assert.deepStrictEqual(Array.from(a.mask), Array.from(b.mask));
});

test('силует поважає бюджет площі', () => {
  for (let i = 0; i < 60; i++) {
    const budget = 120 + i;
    const sil = pixelArt.generateSilhouette(`b-${i}`, { size: 16, maxCells: budget });
    assert.ok(
      sil.targetCells <= budget * 0.86,
      `ціль ${sil.targetCells} перевищує бюджет ${budget}`
    );
  }
});

test('кольорове полотно детерміноване', () => {
  const a = pixelArt.generatePixelArt('ev-1', { size: 32 });
  const b = pixelArt.generatePixelArt('ev-1', { size: 32 });
  assert.deepStrictEqual(Array.from(a.pixels), Array.from(b.pixels));
  assert.ok(a.palette.length > 0);
  assert.ok(a.filledCount > 0);
});

// ═══════════════════════════════════════════════════════════════
section('Правила розміщення');

test('canPlaceSolo забороняє накладання', () => {
  const grid = new Int8Array(16 * 16).fill(-1);
  assert.ok(gameCore.canPlaceSolo(grid, 16, 0, 0, 3, 3));
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) grid[r * 16 + c] = 1;
  assert.ok(!gameCore.canPlaceSolo(grid, 16, 0, 0, 3, 3));
  assert.ok(gameCore.canPlaceSolo(grid, 16, 0, 3, 3, 3), 'сусідня позиція має бути дозволена');
});

test('canPlaceSolo забороняє вихід за межі', () => {
  const grid = new Int8Array(16 * 16).fill(-1);
  assert.ok(!gameCore.canPlaceSolo(grid, 16, 14, 14, 4, 4));
  assert.ok(!gameCore.canPlaceSolo(grid, 16, -1, 0, 2, 2));
});

test('PvP canPlace забороняє дотик до чужої території', () => {
  const grid = new Int8Array(16 * 16).fill(-1);
  grid[5 * 16 + 5] = 1;               // клітинка гравця 1
  assert.ok(!gameCore.canPlace(grid, 16, 4, 4, 1, 1, 0), 'гравець 0 не може стати впритул');
  assert.ok(gameCore.canPlace(grid, 16, 4, 4, 1, 1, 1), 'гравець 1 може стати впритул до себе');
});

// ═══════════════════════════════════════════════════════════════
section('Щоденний виклик — генерація');

test('головоломка детермінована', () => {
  const a = daily.getPuzzle('2026-03-15');
  const b = daily.getPuzzle('2026-03-15');
  assert.deepStrictEqual(a.rolls, b.rolls);
  assert.strictEqual(a.targetCells, b.targetCells);
});

test('рівно 10 кидків, значення 1..6', () => {
  const p = daily.getPuzzle('2026-03-15');
  assert.strictEqual(p.rolls.length, 10);
  p.rolls.forEach(([a, b]) => {
    assert.ok(a >= 1 && a <= 6 && b >= 1 && b <= 6);
  });
});

test('ціль досяжна за бюджетом (60 діб поспіль)', () => {
  for (let i = 0; i < 60; i++) {
    const key = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const p = daily.getPuzzle(key);
    const surplus = p.budget / p.targetCells;
    assert.ok(surplus >= 1.1, `${key}: надлишок лише ${(surplus * 100).toFixed(0)}%`);
    assert.ok(surplus <= 2.0, `${key}: надлишок аж ${(surplus * 100).toFixed(0)}% — задача завелика`);
  }
});

test('бонусні зони лежать усередині силуету', () => {
  const p = daily.getPuzzle('2026-03-15');
  let zones = 0;
  for (let i = 0; i < p.zones.length; i++) {
    if (p.zones[i] !== 0) {
      zones++;
      assert.strictEqual(p.mask[i], 1, `зона на ${i} поза силуетом`);
    }
  }
  assert.ok(zones > 0, 'зон немає взагалі');
});

// ═══════════════════════════════════════════════════════════════
section('Щоденний виклик — перевірка ходів (анти-чит)');

/** Жадібний розв'язувач — імітує розумного гравця. */
function solve(puzzle) {
  const size = puzzle.size;
  const grid = new Int8Array(size * size).fill(-1);
  const moves = [];

  puzzle.rolls.forEach(([d1, d2], rollIdx) => {
    let best = null;
    let bestScore = 0;
    const orientations = d1 === d2 ? [false] : [false, true];
    for (const rot of orientations) {
      const w = rot ? d1 : d2;
      const h = rot ? d2 : d1;
      for (let r = 0; r + h <= size; r++) {
        for (let c = 0; c + w <= size; c++) {
          if (!gameCore.canPlaceSolo(grid, size, r, c, w, h)) continue;
          let score = 0;
          for (let dr = 0; dr < h; dr++) {
            for (let dc = 0; dc < w; dc++) {
              const idx = (r + dr) * size + (c + dc);
              score += puzzle.mask[idx] ? 1 : -1.6;
              if (puzzle.zones[idx] === daily.ZONE_MINE) score -= 3;
              if (puzzle.zones[idx] === daily.ZONE_BLOCK) score += 2;
            }
          }
          if (score > bestScore) { bestScore = score; best = { r, c, rot }; }
        }
      }
    }
    if (best) {
      const w = best.rot ? d1 : d2;
      const h = best.rot ? d2 : d1;
      for (let dr = 0; dr < h; dr++) {
        for (let dc = 0; dc < w; dc++) grid[(best.r + dr) * size + (best.c + dc)] = 1;
      }
      moves.push({ roll: rollIdx, r: best.r, c: best.c, rot: best.rot });
    }
  });
  return moves;
}

/** Перша клітинка силуету — опора, яка не залежить від фігури доби. */
function anyTargetCell(puzzle) {
  return puzzle.mask.findIndex((v) => v === 1);
}

/**
 * Хід, який гарантовано накриває клітинку `cell`: прямокутник центруємо
 * на ній так само, як це робить клієнт.
 *
 * Координати «навмання» більше не годяться: після появи обрізання хід
 * повз силует відхиляється, а фігура щодня інша.
 */
function moveOver(puzzle, rollIdx, cell, rot = false) {
  const [d1, d2] = puzzle.rolls[rollIdx];
  const w = rot ? d1 : d2;
  const h = rot ? d2 : d1;
  const size = puzzle.size;
  return {
    roll: rollIdx,
    r: Math.max(0, Math.min(size - h, Math.floor(cell / size) - Math.floor(h / 2))),
    c: Math.max(0, Math.min(size - w, (cell % size) - Math.floor(w / 2))),
    rot,
  };
}

const puzzle = daily.getPuzzle(profiles.utcDayKey());
const targetCell = anyTargetCell(puzzle);

test('легальне рішення проходить перевірку', () => {
  const res = daily.replay(puzzle, solve(puzzle));
  assert.ok(res.ok, res.error);
  assert.ok(res.score > 0, 'нульовий бал за осмислене рішення');
  assert.ok(res.breakdown.coverage > 0.5, `покриття лише ${res.breakdown.coverage}`);
});

test('повторне використання кидка відхиляється', () => {
  const res = daily.replay(puzzle, [
    moveOver(puzzle, 0, targetCell),
    moveOver(puzzle, 0, targetCell),
  ]);
  assert.ok(!res.ok);
  assert.match(res.error, /двічі/);
});

test('накладання відхиляється', () => {
  // Обидва прямокутники накривають ту саму клітинку силуету, тож
  // другий неминуче лягає на вже зайняте.
  const res = daily.replay(puzzle, [
    moveOver(puzzle, 0, targetCell),
    moveOver(puzzle, 1, targetCell),
  ]);
  assert.ok(!res.ok);
  assert.match(res.error, /позиція/);
});

test('вихід за межі відхиляється', () => {
  const res = daily.replay(puzzle, [{ roll: 0, r: 15, c: 15, rot: false }]);
  assert.ok(!res.ok);
});

test('неіснуючий індекс кидка відхиляється', () => {
  const res = daily.replay(puzzle, [{ roll: 99, r: 0, c: 0, rot: false }]);
  assert.ok(!res.ok);
  assert.match(res.error, /кидка/);
});

test('забагато ходів відхиляється', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ roll: i, r: 0, c: 0, rot: false }));
  const res = daily.replay(puzzle, many);
  assert.ok(!res.ok);
});

test('порожнє рішення дає 0, а не помилку', () => {
  const res = daily.replay(puzzle, []);
  assert.ok(res.ok);
  assert.strictEqual(res.score, 0);
  assert.strictEqual(res.breakdown.skipped, 10);
});

test('пропуск кидків штрафується', () => {
  const full = daily.replay(puzzle, solve(puzzle));
  const partial = daily.replay(puzzle, solve(puzzle).slice(0, 5));
  assert.ok(full.score > partial.score, 'повне рішення має бути кращим');
});

// ═══════════════════════════════════════════════════════════════
section('Щоденний виклик — рахунок і таблиця');

test('надсилання зараховується, стрік росте', () => {
  const p1 = profiles.createProfile('Тестер 1');
  const res = daily.submit(p1.id, profiles.utcDayKey(), solve(puzzle));
  assert.ok(res.ok, res.error);
  assert.ok(res.score > 0);
  assert.strictEqual(profiles.getById(p1.id).dailyStreak, 1);
});

test('рейтингові очки НЕ нараховуються до закриття доби', () => {
  // Місце в таблиці ще невідоме: до півночі гравця можуть обійти.
  const p = profiles.createProfile('Ранній');
  p.accountId = 'acc-early';
  daily.submit(p.id, profiles.utcDayKey(), solve(puzzle));
  assert.strictEqual(profiles.getById(p.id).seasonRp || 0, 0, 'очки видали наперед');
});

test('очки нараховуються при закритті доби', () => {
  const dayKey = '2020-05-05';
  const p = profiles.createProfile('Пізній');
  p.accountId = 'acc-late';
  rankings.ensureRatingFields(p);
  const db = store.get();
  db.daily[dayKey] = {
    entries: {
      [p.id]: {
        profileId: p.id, name: p.name, clanId: null, score: 7000,
        breakdown: { coverage: 0.9, perfect: false }, moves: [], at: Date.now(),
      },
    },
  };
  rankings.closeDay(dayKey);
  assert.ok(profiles.getById(p.id).seasonRp > 0, 'очки не нарахували');
});

test('гірша повторна спроба не псує результат', () => {
  const p = profiles.createProfile('Тестер 2');
  const good = daily.submit(p.id, profiles.utcDayKey(), solve(puzzle));
  const worse = daily.submit(p.id, profiles.utcDayKey(), [
    moveOver(puzzle, 0, targetCell),
  ]);
  assert.ok(worse.ok);
  assert.strictEqual(worse.improved, false);
  assert.strictEqual(worse.best, good.score);
});

test('рейтинг нараховується лише за першу спробу доби', () => {
  const p = profiles.createProfile('Тестер 3');
  daily.submit(p.id, profiles.utcDayKey(), solve(puzzle));
  const afterFirst = profiles.getById(p.id).rating;
  daily.submit(p.id, profiles.utcDayKey(), solve(puzzle));
  assert.strictEqual(profiles.getById(p.id).rating, afterFirst, 'подвійне нарахування');
});

test('результат за іншу добу відхиляється', () => {
  const p = profiles.createProfile('Тестер 4');
  const res = daily.submit(p.id, '2020-01-01', solve(puzzle));
  assert.ok(res.error, 'сервер прийняв чужу добу');
});

test('таблиця лідерів сортується за спаданням', () => {
  const lb = daily.leaderboard(profiles.utcDayKey(), { limit: 100 });
  assert.ok(lb.total >= 3);
  for (let i = 1; i < lb.top.length; i++) {
    assert.ok(lb.top[i - 1].score >= lb.top[i].score, 'порушено порядок');
    assert.strictEqual(lb.top[i].rank, i + 1);
  }
});

// ═══════════════════════════════════════════════════════════════
section('Клани');

test('створення клану', () => {
  const leader = profiles.createProfile('Лідер');
  const res = clans.createClan(leader.id, { name: 'Тестовий клан', tag: 'TST' });
  assert.ok(res.clan, res.error);
  assert.strictEqual(res.clan.tag, 'TST');
  assert.strictEqual(profiles.getById(leader.id).clanId, res.clan.id);
});

test('дублікат тега відхиляється', () => {
  const p = profiles.createProfile('Другий');
  const res = clans.createClan(p.id, { name: 'Інший', tag: 'TST' });
  assert.ok(res.error);
});

test('некоректний тег відхиляється', () => {
  const p = profiles.createProfile('Третій');
  assert.ok(clans.createClan(p.id, { name: 'X', tag: 'A' }).error, 'тег з 1 символу');
  assert.ok(clans.createClan(p.id, { name: 'X', tag: '' }).error, 'порожній тег');
});

test('вступ до клану', () => {
  const p = profiles.createProfile('Новачок');
  const res = clans.joinClan(p.id, 'TST');
  assert.ok(res.clan, res.error);
  assert.strictEqual(profiles.getById(p.id).clanId, res.clan.id);
});

test('подвійний вступ відхиляється', () => {
  const p = profiles.createProfile('Дубль');
  clans.joinClan(p.id, 'TST');
  assert.ok(clans.joinClan(p.id, 'TST').error);
});

test('лідерство переходить при виході лідера', () => {
  const leader = profiles.createProfile('Л2');
  const created = clans.createClan(leader.id, { name: 'Спадок', tag: 'HEIR' }).clan;
  const member = profiles.createProfile('Спадкоємець');
  clans.joinClan(member.id, 'HEIR');
  clans.leaveClan(leader.id);
  assert.strictEqual(clans.getById(created.id).leaderId, member.id);
});

test('порожній клан розпускається і звільняє тег', () => {
  const solo = profiles.createProfile('Самітник');
  const created = clans.createClan(solo.id, { name: 'Зникне', tag: 'GONE' }).clan;
  clans.leaveClan(solo.id);
  assert.strictEqual(clans.getById(created.id), null);
  const other = profiles.createProfile('Наступник');
  assert.ok(clans.createClan(other.id, { name: 'Новий', tag: 'GONE' }).clan, 'тег не звільнився');
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle');

const event = battle.getCurrentEvent('daily');
const target = battle.getTarget(event.id, event.size);

/** Створює клан із n учасників і повертає їхні профілі. */
function makeClan(tag, name, size) {
  const leader = profiles.createProfile(`${tag}-лідер`);
  const clan = clans.createClan(leader.id, { name, tag }).clan;
  const members = [leader];
  for (let i = 1; i < size; i++) {
    const m = profiles.createProfile(`${tag}-${i}`);
    clans.joinClan(m.id, tag);
    members.push(m);
  }
  return { clan, members };
}

/**
 * Малює на дошці клану напряму (в обхід кидків/кулдауну),
 * щоб детерміновано відтворити сценарій.
 */
function paintDirect(board, size, r, c, w, h, colorIdx, profileId, tMs) {
  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr >= size || cc >= size) continue;
      board.canvas[rr * size + cc] = colorIdx;
    }
  }
  const stat = board.contributors[profileId] || { placements: 0, gain: 0, firstAt: 0, lastAt: 0 };
  stat.placements += 1;
  stat.lastAt = Date.now();
  board.contributors[profileId] = stat;
  board.placements += 1;
  board.log.push({ t: tMs, p: profileId, r, c, w, h, ci: colorIdx });
}

test('measure рахує точність і чистоту', () => {
  const { clan } = makeClan('MSR', 'Вимірювач', 3);
  const board = battle.getBoard(event, clan.id, { create: true });
  const m0 = battle.measure(board, target);
  assert.strictEqual(m0.correct, 0);
  assert.strictEqual(m0.painted, 0);

  // Копіюємо ціль повністю — має бути 100% точності й чистоти.
  for (let i = 0; i < target.pixels.length; i++) board.canvas[i] = target.pixels[i];
  const m1 = battle.measure(board, target);
  assert.strictEqual(m1.correct, target.filledCount);
  assert.strictEqual(m1.accuracy, 1);
  assert.strictEqual(m1.purity, 1);
  assert.strictEqual(m1.wrong, 0);
});

test('зафарбування поза ціллю знижує чистоту', () => {
  const { clan } = makeClan('DRT', 'Нечупара', 3);
  const board = battle.getBoard(event, clan.id, { create: true });
  for (let i = 0; i < target.pixels.length; i++) board.canvas[i] = 0; // усе одним кольором
  const m = battle.measure(board, target);
  assert.ok(m.purity < 1, 'чистота має впасти');
  assert.ok(m.wrong > 0);
});

test('малювання без кидка відхиляється', () => {
  const { members } = makeClan('NRL', 'Без кидка', 2);
  const res = battle.paint(event.id, members[0].id, { r: 0, c: 0, rot: false, color: 0 });
  assert.ok(res.error);
  assert.match(res.error, /кубик/);
});

test('гравець без клану не може грати', () => {
  const loner = profiles.createProfile('Одинак');
  const res = battle.roll(event.id, loner.id);
  assert.ok(res.error);
  assert.match(res.error, /клан/);
});

test('кидок + малювання працюють, кулдаун вмикається', () => {
  const { members } = makeClan('PNT', 'Малярі', 2);
  const rolled = battle.roll(event.id, members[0].id);
  assert.ok(rolled.ok, rolled.error);
  const painted = battle.paint(event.id, members[0].id, { r: 0, c: 0, rot: false, color: 0 });
  assert.ok(painted.ok, painted.error);
  const again = battle.roll(event.id, members[0].id);
  assert.ok(again.error, 'кулдаун не спрацював');
  assert.ok(again.waitMs > 0);
});

test('малювання за межі полотна відхиляється', () => {
  const { members } = makeClan('OOB', 'За межами', 2);
  battle.roll(event.id, members[0].id);
  const res = battle.paint(event.id, members[0].id, {
    r: event.size - 1, c: event.size - 1, rot: false, color: 0,
  });
  assert.ok(res.error, 'сервер прийняв вихід за межі');
});

test('неіснуючий колір відхиляється', () => {
  const { members } = makeClan('CLR', 'Кольори', 2);
  battle.roll(event.id, members[0].id);
  const res = battle.paint(event.id, members[0].id, { r: 0, c: 0, rot: false, color: 999 });
  assert.ok(res.error);
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle — чесність до малих кланів');

test('малий злагоджений клан обіграє великий неохайний', () => {
  const ev = battle.getCurrentEvent('weekly');

  /**
   * Полотно тепер має ВЛАСНИЙ розмір у кожного клану, тож малювати
   * обидва з кроком ev.size означало б класти пікселі мимо клітинок
   * і порівнювати два зіпсовані полотна. Беремо розмір і ціль із самої
   * дошки — інакше тест «проходить», нічого не перевіряючи.
   */
  const fill = (board, members, activeCount, spoilEveryThird, stepMs) => {
    const size = board.size;
    const tgt = battle.getTarget(ev.id, size);
    let n = 0;
    for (let i = 0; i < tgt.pixels.length; i++) {
      if (tgt.pixels[i] === -1) continue;
      const color = spoilEveryThird && n % 3 === 0
        ? (tgt.pixels[i] + 1) % tgt.palette.length
        : tgt.pixels[i];
      paintDirect(
        board, size, Math.floor(i / size), i % size, 1, 1,
        color, members[n % activeCount].id, i * stepMs
      );
      n++;
    }
  };

  // МАЛИЙ КЛАН: 20 людей, усі 20 працюють, малюють точно за ціллю.
  const small = makeClan('SML', 'Малий загін', 20);
  const smallBoard = battle.getBoard(ev, small.clan.id, { create: true });
  fill(smallBoard, small.members, 20, false, 10);

  // ВЕЛИКИЙ КЛАН: 200 людей, працюють лише 40, мажуть абияк —
  // накривають ту саму площу, але з помилками й поверх одне одного.
  const big = makeClan('BIG', 'Велика орда', 200);
  const bigBoard = battle.getBoard(ev, big.clan.id, { create: true });
  fill(bigBoard, big.members, 40, true, 4);

  // Полотна справді різні — інакше решта перевірки безпредметна.
  assert.ok(
    bigBoard.size > smallBoard.size,
    `полотна не масштабувались: ${smallBoard.size} і ${bigBoard.size}`
  );
  // ...і завершили раніше за малих.
  bigBoard.completedAt = ev.startsAt + 3600000;

  const table = battle.standings(ev.id);
  const smallRow = table.find((t) => t.clanId === small.clan.id);
  const bigRow = table.find((t) => t.clanId === big.clan.id);

  console.log(
    `     малий: ${smallRow.total} балів (активність ${smallRow.metrics.activity}, ` +
    `чистота ${smallRow.metrics.purity}, віддача ${smallRow.metrics.perCapita})`
  );
  console.log(
    `     великий: ${bigRow.total} балів (активність ${bigRow.metrics.activity}, ` +
    `чистота ${bigRow.metrics.purity}, віддача ${bigRow.metrics.perCapita})`
  );

  assert.ok(
    smallRow.total > bigRow.total,
    `малий клан програв (${smallRow.total} проти ${bigRow.total})`
  );
  assert.ok(smallRow.metrics.activity > bigRow.metrics.activity, 'активність не спрацювала');
  assert.ok(smallRow.metrics.purity > bigRow.metrics.purity, 'чистота не спрацювала');
});

test('нагороди роздаються за завершення, а не лише за місце', () => {
  const ev = battle.getCurrentEvent('weekly');
  const before = {};
  const table = battle.standings(ev.id);
  table.forEach((row) => {
    clans.memberIds(row.clanId).forEach((id) => {
      before[id] = profiles.getById(id).rating;
    });
  });

  const result = battle.finalize(ev.id);
  assert.ok(result, 'подія не закрилася');
  assert.ok(result.awards.length > 0, 'нагород немає');

  const winner = result.awards.find((a) => a.rank === 1);
  // Престиж клану лишився на старій шкалі, а гравці тепер отримують
  // рейтингові очки за місцем — це дві різні валюти.
  assert.ok(winner.clanPrestige >= 2500, `клан отримав лише ${winner.clanPrestige}`);
  assert.ok(winner.rpMax > 0, 'учасникам не нарахували очок');

  // Косметика видана і клану, і кожному учаснику.
  const winnerClan = clans.getById(winner.clanId);
  assert.ok(winnerClan.cosmetics.includes('banner-gold'), 'клан без косметики');
  const anyMember = clans.memberIds(winner.clanId)[0];
  assert.ok(
    profiles.getById(anyMember).cosmetics.includes('banner-gold'),
    'учасник без косметики'
  );

  // Рейтинг реально змінився хоч комусь.
  const changed = Object.keys(before).some((id) => profiles.getById(id).rating !== before[id]);
  assert.ok(changed, 'рейтинг нікому не нарахували');
});

test('повторне закриття події не дублює нагороди', () => {
  const ev = battle.getCurrentEvent('weekly');
  const anyClan = battle.standings(ev.id)[0];
  const member = clans.memberIds(anyClan.clanId)[0];
  const before = profiles.getById(member).rating;
  battle.finalize(ev.id);
  assert.strictEqual(profiles.getById(member).rating, before, 'нагороду видали двічі');
});

test('таймлапс містить журнал і внески', () => {
  const ev = battle.getCurrentEvent('weekly');
  const row = battle.standings(ev.id)[0];
  const tl = battle.timelapse(ev.id, row.clanId);
  assert.ok(tl, 'таймлапс порожній');
  assert.ok(tl.log.length > 0, 'журнал порожній');
  assert.ok(tl.contributors.length > 0, 'внесків немає');
  assert.ok(tl.palette.length > 0);
  for (let i = 1; i < tl.log.length; i++) {
    assert.ok(tl.log[i].t >= tl.log[i - 1].t, 'журнал не впорядкований за часом');
  }
});

// ═══════════════════════════════════════════════════════════════
section('Персистентність');

test('запис і читання бази', () => {
  store.saveSync();
  const fs = require('fs');
  assert.ok(fs.existsSync(store.DB_FILE), 'файл бази не створено');
  const raw = JSON.parse(fs.readFileSync(store.DB_FILE, 'utf8'));
  assert.ok(Object.keys(raw.profiles).length > 0);
  assert.ok(Object.keys(raw.clans).length > 0);
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle — полотно за складом клану');

/**
 * Синтетична подія під конкретний тест.
 * Навмисно БЕЗ rollLimitPerDay і bonusOptions — так кожен тест заразом
 * перевіряє ліниву міграцію старих записів бази.
 */
function makeEvent(periodId, id) {
  const db = store.get();
  const now = Date.now();
  db.events[id] = {
    id,
    periodId,
    periodKey: id.split(':')[1],
    size: battle.PERIODS[periodId].size,
    startsAt: now - 60000,
    endsAt: now + 86400000,
    status: 'active',
    boards: {},
    finishedAt: null,
  };
  return db.events[id];
}

/** Заповнює полотно клану до заданої точності, минаючи кидки. */
function fillAccuracy(event, clanId, ratio) {
  const board = battle.getBoard(event, clanId, { create: true });
  const target = battle.getTarget(event.id, board.size);
  const need = Math.ceil(target.filledCount * ratio);
  let done = 0;
  for (let i = 0; i < target.pixels.length && done < need; i++) {
    if (target.pixels[i] === -1) continue;
    board.canvas[i] = target.pixels[i];
    done++;
  }
  return board;
}

test('полотно росте зі складом і тримається меж періоду', () => {
  const sizes = [1, 4, 20, 60, 200].map((n) => battle.computeBoardSize('weekly', n));
  for (let i = 1; i < sizes.length; i++) {
    assert.ok(sizes[i] >= sizes[i - 1], `розмір не монотонний: ${sizes.join(' ')}`);
  }
  assert.ok(sizes[sizes.length - 1] > sizes[0], 'великий клан не дістав більшого полотна');
  assert.strictEqual(sizes[0], battle.PERIODS.weekly.minSize);
  assert.strictEqual(sizes[sizes.length - 1], battle.PERIODS.weekly.maxSize);
  sizes.forEach((s) => assert.strictEqual(s % 4, 0, `розмір ${s} не на драбині`));
});

test('в одній події клани дістають полотна різного розміру', () => {
  const ev = makeEvent('weekly', 'weekly:2099-W01');
  const small = makeClan('CS1', 'Мала команда', 4);
  const big = makeClan('CB1', 'Велика команда', 120);
  const sb = battle.getBoard(ev, small.clan.id, { create: true });
  const bb = battle.getBoard(ev, big.clan.id, { create: true });
  assert.ok(bb.size > sb.size, `${bb.size} не більше за ${sb.size}`);
  assert.strictEqual(sb.canvas.length, sb.size * sb.size);
  assert.strictEqual(bb.canvas.length, bb.size * bb.size);
});

test('розмір заморожується на старті — вигнати людей не допоможе', () => {
  const ev = makeEvent('weekly', 'weekly:2099-W02');
  const { clan, members } = makeClan('FRZ', 'Заморожені', 12);
  const size = battle.getBoard(ev, clan.id, { create: true }).size;
  for (let i = 6; i < 12; i++) clans.leaveClan(members[i].id);
  const board = battle.getBoard(ev, clan.id);
  assert.strictEqual(board.size, size, 'полотно зменшилось після виключень');
  assert.strictEqual(board.rosterAtStart, 12);
});

test('одна й та сама картинка в різних роздільностях', () => {
  const key = 'weekly:2099-W03';
  const master = pixelArt.generatePixelArtMaster(key);
  const small = pixelArt.generatePixelArt(key, { size: 16 });
  const large = pixelArt.generatePixelArt(key, { size: 48 });

  assert.strictEqual(small.name, large.name, 'різні картинки на різних полотнах');
  assert.deepStrictEqual(small.palette, large.palette, 'палітра поїхала');
  for (const art of [small, large]) {
    const ref = pixelArt.resamplePixels(master.pixels, master.size, art.width);
    assert.deepStrictEqual(Array.from(art.pixels), Array.from(ref), 'картинка не з майстра');
  }
  assert.strictEqual(large.pixels.length, 48 * 48);
});

test('getTarget ключується парою (подія, розмір)', () => {
  const ev = makeEvent('daily', 'daily:2099-01-01');
  const a = battle.getTarget(ev.id, 16);
  const b = battle.getTarget(ev.id, 32);
  assert.strictEqual(a.pixels.length, 256);
  assert.strictEqual(b.pixels.length, 1024);
  assert.strictEqual(a.name, b.name);
  assert.deepStrictEqual(a.palette, b.palette);
});

test('стара дошка без size і без нових полів лікується на льоту', () => {
  const ev = makeEvent('daily', 'daily:2099-01-02');
  const { clan } = makeClan('OLD', 'Стара дошка', 5);
  ev.boards[clan.id] = {
    clanId: clan.id,
    rosterAtStart: 5,
    canvas: new Array(24 * 24).fill(-1),
    log: [],
    contributors: {},
    placements: 0,
    startedAt: Date.now(),
    completedAt: null,
    bestCorrect: 0,
  };
  const board = battle.getBoard(ev, clan.id);
  assert.strictEqual(board.size, 24, 'розмір не відновлено з полотна');
  assert.ok(board.rollUsage && board.rollBonus && board.pending, 'нові поля не дописані');
  assert.strictEqual(board.stage2, null);
  assert.strictEqual(ev.rollLimitPerDay, battle.PERIODS.daily.rollLimitPerDay);
  assert.strictEqual(ev.bonusOptions.length, 3);
});

test('полотно, намальоване чужим кроком рядка, не втрачається', () => {
  const ev = makeEvent('weekly', 'weekly:2099-W04');
  const { clan } = makeClan('SEE', 'Посів', 4);
  const board = battle.getBoard(ev, clan.id, { create: true });
  assert.ok(board.size < 32, 'для перевірки потрібне мале полотно');
  for (let i = 0; i < 32 * 32; i++) board.canvas[i] = 0; // сторонній скрипт, крок 32
  const fixed = battle.getBoard(ev, clan.id);
  assert.strictEqual(fixed.size, 32, 'розмір не підтягнувся під полотно');
  assert.strictEqual(fixed.canvas.length, 1024, 'полотно обрізали');
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle — денний ліміт кидків');

test('ліміт фіксується на створенні події й не читає новий дефолт', () => {
  const ev = makeEvent('daily', 'daily:2099-02-01');
  const { clan, members } = makeClan('LIM', 'Ліміт', 3);
  battle.getBoard(ev, clan.id, { create: true });
  const original = battle.PERIODS.daily.rollLimitPerDay;
  assert.strictEqual(ev.rollLimitPerDay, original);
  try {
    battle.PERIODS.daily.rollLimitPerDay = 5; // «змінили дефолт у коді»
    const res = battle.roll(ev.id, members[0].id);
    assert.ok(res.ok, res.error);
    assert.strictEqual(res.rolls.limit, original, 'подія перечитала новий дефолт');
  } finally {
    battle.PERIODS.daily.rollLimitPerDay = original;
  }
});

test('виданий, але не намальований кидок не списується вдруге', () => {
  const ev = makeEvent('daily', 'daily:2099-02-02');
  const { clan, members } = makeClan('PND', 'Кубики в руці', 3);
  battle.getBoard(ev, clan.id, { create: true });
  const first = battle.roll(ev.id, members[0].id);
  assert.ok(first.ok, first.error);
  assert.strictEqual(first.rolls.used, 1);

  const again = battle.roll(ev.id, members[0].id);
  assert.deepStrictEqual(again.dice, first.dice, 'кубики перекинулись');
  assert.strictEqual(again.pending, true);
  assert.strictEqual(again.rolls.used, 1, 'кидок списали двічі');
  assert.strictEqual(again.rolls.left, first.rolls.left);
});

test('вичерпаний ліміт повертає roll_limit і час поновлення', () => {
  const ev = makeEvent('daily', 'daily:2099-02-03');
  const { clan, members } = makeClan('EXH', 'Вичерпані', 2);
  const board = battle.getBoard(ev, clan.id, { create: true });
  const dayKey = new Date().toISOString().slice(0, 10);
  board.rollUsage[members[0].id] = { [dayKey]: ev.rollLimitPerDay };

  const res = battle.roll(ev.id, members[0].id);
  assert.strictEqual(res.code, 'roll_limit');
  assert.ok(res.error);
  const d = new Date();
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 86400000;
  assert.strictEqual(res.resetsAt, midnight, 'поновлення не о півночі UTC');
  assert.strictEqual(res.rolls.left, 0);
});

test('бонусні кидки піднімають стелю доби й лишають слід у гаманці', () => {
  const ev = makeEvent('daily', 'daily:2099-02-04');
  const { clan, members } = makeClan('BNS', 'Бонусні кидки', 2);
  const board = battle.getBoard(ev, clan.id, { create: true });
  const dayKey = new Date().toISOString().slice(0, 10);
  board.rollUsage[members[0].id] = { [dayKey]: ev.rollLimitPerDay };
  assert.strictEqual(battle.roll(ev.id, members[0].id).code, 'roll_limit');

  const grant = battle.grantBonusRolls(members[0].id, ev.id, 3, 'тестова видача');
  assert.ok(grant.ok, grant.error);
  assert.strictEqual(grant.rolls.bonus, 3);
  assert.strictEqual(grant.rolls.left, 3);

  const after = battle.roll(ev.id, members[0].id);
  assert.ok(after.ok, after.error);
  assert.strictEqual(after.rolls.left, 2);

  const wallet = battle.getWallet(members[0].id);
  assert.strictEqual(wallet.ledger[0].type, 'grant');
  assert.strictEqual(wallet.ledger[0].amount, 3);
  assert.strictEqual(wallet.ledger[0].currency, 'rolls');
});

test('покупка кидків відмовляє «в розробці» й нічого не змінює', () => {
  const ev = makeEvent('daily', 'daily:2099-02-05');
  const { clan, members } = makeClan('SHOP', 'Крамниця', 2);
  const board = battle.getBoard(ev, clan.id, { create: true });
  const before = battle.rollState(ev, board, members[0].id);

  const res = battle.purchaseRolls(members[0].id, ev.id, 'pack-5');
  assert.ok(res.error);
  assert.strictEqual(res.code, 'in_development');
  assert.match(res.error, /розробці/);
  assert.deepStrictEqual(battle.rollState(ev, board, members[0].id), before, 'норма змінилась');
  assert.strictEqual(battle.getWallet(members[0].id).balance, 0);
  assert.strictEqual(battle.getWallet(members[0].id).ledger.length, 0, 'зайвий запис у журналі');
});

test('клієнт бачить власну норму, але не бачить економіки', () => {
  const ev = makeEvent('daily', 'daily:2099-02-06');
  const { clan, members } = makeClan('PUB', 'Подання', 3);
  battle.getBoard(ev, clan.id, { create: true });
  battle.roll(ev.id, members[0].id);

  const pub = battle.publicEvent(ev.id, members[0].id);
  assert.deepStrictEqual(pub.economy, { enabled: false, status: 'in_development' });
  const rolls = pub.myBoard.rolls;
  assert.strictEqual(rolls.used, 1);
  assert.strictEqual(rolls.limit, ev.rollLimitPerDay);
  assert.strictEqual(rolls.bonus, 0);
  assert.strictEqual(rolls.left, rolls.limit + rolls.bonus - rolls.used);
  assert.ok(rolls.resetsAt > Date.now());
  assert.strictEqual(pub.size, pub.myBoard.size, 'ціль і полотно різного розміру');
  assert.strictEqual(pub.target.pixels.length, pub.myBoard.canvas.length);
  // Вимкнена вітрина не має просочити ані цін, ані наборів.
  assert.ok(!/pack-|price|balance/.test(JSON.stringify(pub)), 'у відповідь просочилась крамниця');
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle — друга фігура');

test('до 70% точності вибір закритий', () => {
  const ev = makeEvent('daily', 'daily:2099-03-01');
  const { clan, members } = makeClan('BN1', 'Ще рано', 4);
  fillAccuracy(ev, clan.id, 0.5);

  const opts = battle.getBonusOptions(ev.id, clan.id);
  assert.strictEqual(opts.unlocked, false);
  assert.strictEqual(opts.chosen, null);
  assert.strictEqual(opts.options.length, 3);
  assert.strictEqual(opts.threshold, 0.7);

  const res = battle.chooseBonus(ev.id, clan.id, opts.options[0].artKey, members[0].id);
  assert.strictEqual(res.code, 'locked');
});

test('кандидати однакові для всіх кланів, але в роздільності кожного', () => {
  const ev = makeEvent('daily', 'daily:2099-03-02');
  const small = makeClan('BN2', 'Мала', 4);
  const big = makeClan('BN3', 'Велика', 60);
  fillAccuracy(ev, small.clan.id, 0.75);
  fillAccuracy(ev, big.clan.id, 0.75);

  const a = battle.getBonusOptions(ev.id, small.clan.id);
  const b = battle.getBonusOptions(ev.id, big.clan.id);
  assert.deepStrictEqual(a.options.map((o) => o.artKey), b.options.map((o) => o.artKey));
  assert.deepStrictEqual(a.options.map((o) => o.name), b.options.map((o) => o.name));
  assert.ok(b.size > a.size, 'полотна однакові — перевірка беззмістовна');
  assert.strictEqual(a.options[0].pixels.length, a.size * a.size);
  assert.strictEqual(b.options[0].pixels.length, b.size * b.size);
  assert.strictEqual(a.unlocked, true);
});

test('обирає лідер або офіцер, не рядовий учасник', () => {
  const ev = makeEvent('daily', 'daily:2099-03-03');
  const { clan, members } = makeClan('BN4', 'Ролі', 5);
  fillAccuracy(ev, clan.id, 0.72);
  const opts = battle.getBonusOptions(ev.id, clan.id);
  const artKey = opts.options[1].artKey;

  const rank = members[3].id;
  assert.strictEqual(battle.chooseBonus(ev.id, clan.id, artKey, rank).code, 'forbidden');
  assert.strictEqual(
    battle.chooseBonus(ev.id, clan.id, 'невідома:фігура', members[0].id).code,
    'unknown_art'
  );

  clans.setRole(members[0].id, rank, clans.ROLE_OFFICER);
  const good = battle.chooseBonus(ev.id, clan.id, artKey, rank);
  assert.ok(good.ok, good.error);
  assert.strictEqual(good.stage2.artKey, artKey);
  assert.strictEqual(good.stage2.canvas.length, good.stage2.size * good.stage2.size);

  const twice = battle.chooseBonus(ev.id, clan.id, opts.options[0].artKey, members[0].id);
  assert.strictEqual(twice.code, 'already_chosen');
});

test('друга фігура малюється з тієї самої денної норми кидків', () => {
  const ev = makeEvent('daily', 'daily:2099-03-04');
  const { clan, members } = makeClan('BN5', 'Спільна норма', 5);
  fillAccuracy(ev, clan.id, 0.75);
  const opts = battle.getBonusOptions(ev.id, clan.id);
  battle.chooseBonus(ev.id, clan.id, opts.options[0].artKey, members[0].id);

  const painter = members[1].id;
  const rolled = battle.roll(ev.id, painter);
  assert.ok(rolled.ok, rolled.error);
  assert.strictEqual(rolled.rolls.used, 1);

  const painted = battle.paint(ev.id, painter, { r: 0, c: 0, rot: false, color: 0, stage: 2 });
  assert.ok(painted.ok, painted.error);
  assert.strictEqual(painted.stage, 2);
  // Списано під час кидка, а не малювання — норма спільна для обох фігур.
  assert.strictEqual(painted.rolls.used, 1);

  const board = battle.getBoard(ev, clan.id);
  assert.strictEqual(board.stage2.log.length, 1);
  assert.strictEqual(board.log.length, 0, 'мазок потрапив у журнал основної фігури');
  assert.strictEqual(board.placements, 0, 'мазок зарахувався в основну статистику');
  assert.ok(board.stage2.contributors[painter], 'внесок у другу фігуру не записано');
});

test('малювання другої фігури без вибору відхиляється', () => {
  const ev = makeEvent('daily', 'daily:2099-03-05');
  const { clan, members } = makeClan('BN6', 'Без вибору', 3);
  battle.getBoard(ev, clan.id, { create: true });
  battle.roll(ev.id, members[0].id);
  const res = battle.paint(ev.id, members[0].id, { r: 0, c: 0, rot: false, color: 0, stage: 2 });
  assert.strictEqual(res.code, 'stage2_locked');
});

test('друга фігура не дає жодного бала в таблицю', () => {
  const ev = makeEvent('daily', 'daily:2099-03-06');
  const { clan, members } = makeClan('BN7', 'Без впливу', 6);
  const board = fillAccuracy(ev, clan.id, 0.8);
  board.contributors[members[0].id] = { placements: 5, gain: 50, firstAt: 0, lastAt: 0 };

  const before = battle.standings(ev.id).find((r) => r.clanId === clan.id);
  const opts = battle.getBonusOptions(ev.id, clan.id);
  battle.chooseBonus(ev.id, clan.id, opts.options[0].artKey, members[0].id);

  const art = battle.getTarget(board.stage2.artKey, board.size);
  for (let i = 0; i < art.pixels.length; i++) board.stage2.canvas[i] = art.pixels[i];
  board.stage2.completedAt = Date.now();
  board.stage2.contributors[members[1].id] = { placements: 9, gain: 90, firstAt: 0, lastAt: 0 };

  const after = battle.standings(ev.id).find((r) => r.clanId === clan.id);
  assert.strictEqual(after.total, before.total, 'друга фігура вплинула на бал');
  assert.deepStrictEqual(after.parts, before.parts);
});

test('завершена друга фігура платить особисті RP пропорційно внеску', () => {
  const ev = makeEvent('daily', 'daily:2099-03-07');
  const { clan, members } = makeClan('BN8', 'Бонусні очки', 6);
  const board = fillAccuracy(ev, clan.id, 1);
  board.contributors[members[0].id] = { placements: 10, gain: 100, firstAt: 0, lastAt: 0 };

  const opts = battle.getBonusOptions(ev.id, clan.id);
  battle.chooseBonus(ev.id, clan.id, opts.options[0].artKey, members[0].id);
  const art = battle.getTarget(board.stage2.artKey, board.size);
  for (let i = 0; i < art.pixels.length; i++) board.stage2.canvas[i] = art.pixels[i];
  board.stage2.completedAt = Date.now();
  board.stage2.contributors[members[2].id] = { placements: 8, gain: 80, firstAt: 0, lastAt: 0 };
  board.stage2.contributors[members[3].id] = { placements: 2, gain: 20, firstAt: 0, lastAt: 0 };

  const before = members.map((m) => profiles.getById(m.id).lifetimeRp || 0);
  const result = battle.finalize(ev.id);
  const award = result.awards.find((a) => a.clanId === clan.id);
  assert.ok(award.stage2, 'нагорода за другу фігуру відсутня');
  assert.strictEqual(award.stage2.rewarded, 2);
  assert.ok(award.stage2.rpTotal > 0);

  const bonusOf = (idx) => (profiles.getById(members[idx].id).rpLog || [])
    .filter((e) => e.source === 'battle-bonus')
    .reduce((s, e) => s + e.amount, 0);
  assert.ok(bonusOf(2) > bonusOf(3), 'більший внесок не дав більшої нагороди');
  assert.strictEqual(bonusOf(4), 0, 'бонус дістався тому, хто другу фігуру не малював');
  assert.ok(profiles.getById(members[2].id).lifetimeRp > before[2]);
});

test('таймлапс уміє показати другу фігуру', () => {
  const ev = makeEvent('daily', 'daily:2099-03-08');
  const { clan, members } = makeClan('BN9', 'Таймлапс', 5);
  const board = fillAccuracy(ev, clan.id, 0.75);
  assert.strictEqual(battle.timelapse(ev.id, clan.id, 2), null, 'друга фігура ще не обрана');

  const opts = battle.getBonusOptions(ev.id, clan.id);
  battle.chooseBonus(ev.id, clan.id, opts.options[2].artKey, members[0].id);
  const painter = members[1].id;
  battle.roll(ev.id, painter);
  battle.paint(ev.id, painter, { r: 1, c: 1, rot: false, color: 0, stage: 2 });

  const first = battle.timelapse(ev.id, clan.id);
  const second = battle.timelapse(ev.id, clan.id, 2);
  assert.strictEqual(first.stage, 1);
  assert.strictEqual(second.stage, 2);
  assert.strictEqual(second.size, board.size);
  assert.strictEqual(second.log.length, 1);
  assert.notDeepStrictEqual(first.targetPixels, second.targetPixels, 'фігури однакові');
  assert.strictEqual(first.hasStage2, true);
});

// ═══════════════════════════════════════════════════════════════
section('Pixel Art Battle — чесність при полотнах різного розміру');

test('більше полотно не дає переваги у ВІДДАЧІ', () => {
  const ev = makeEvent('weekly', 'weekly:2099-W20');

  /** Ідеальне відтворення власної картинки силами `active` учасників. */
  function paintPerfectly(group, active) {
    const board = battle.getBoard(ev, group.clan.id, { create: true });
    const target = battle.getTarget(ev.id, board.size);
    let k = 0;
    for (let i = 0; i < target.pixels.length; i++) {
      if (target.pixels[i] === -1) continue;
      board.canvas[i] = target.pixels[i];
      const who = group.members[k % active].id;
      const stat = board.contributors[who] || { placements: 0, gain: 0, firstAt: 0, lastAt: 0 };
      stat.placements += 1;
      stat.gain += 1;
      board.contributors[who] = stat;
      board.placements += 1;
      k++;
    }
    return board;
  }

  const small = makeClan('FS1', 'Мала злагоджена', 10);
  const big = makeClan('FB1', 'Велика млява', 150);
  paintPerfectly(small, 10);  // 10 з 10 працюють
  paintPerfectly(big, 30);    // 30 зі 150

  const table = battle.standings(ev.id);
  const s = table.find((r) => r.clanId === small.clan.id);
  const b = table.find((r) => r.clanId === big.clan.id);

  assert.strictEqual(s.metrics.accuracy, 1);
  assert.strictEqual(b.metrics.accuracy, 1);
  assert.ok(b.metrics.size > s.metrics.size, 'полотна не розійшлись — перевірка беззмістовна');

  // Сира метрика «пікселів на людину» тут на боці великого клану — саме
  // тому ВІДДАЧА рахується в частках власної картинки, а не в пікселях.
  assert.ok(b.metrics.perCapita > s.metrics.perCapita, 'сценарій втратив сенс');
  assert.ok(
    s.parts.efficiency > b.parts.efficiency,
    `віддача віддала перевагу великому полотну: ${s.parts.efficiency} проти ${b.parts.efficiency}`
  );
  assert.ok(s.total > b.total, `малий клан програв: ${s.total} проти ${b.total}`);
});

// ═══════════════════════════════════════════════════════════════
section('Щоденний виклик — обрізання прямокутників');

/**
 * Головоломка з намальованим силуетом — щоб перевіряти правила на
 * точних числах, а не на фігурі, яка щодня інша.
 *
 *   makePuzzle(['.##.', '####'], [[2, 2]])
 */
function makePuzzle(rows, rolls) {
  const size = rows[0].length;
  const mask = new Uint8Array(size * size);
  rows.forEach((row, r) => {
    [...row].forEach((ch, c) => { if (ch === '#') mask[r * size + c] = 1; });
  });
  let targetCells = 0;
  mask.forEach((v) => { targetCells += v; });
  return {
    dateKey: 'test',
    size,
    rounds: rolls.length,
    rolls,
    budget: rolls.reduce((s, [a, b]) => s + a * b, 0),
    mask,
    zones: new Int8Array(size * size),
    targetCells,
  };
}

test('зайва частина прямокутника не лягає на поле', () => {
  // Силует 2×2 у куті, кидок 3×3 поверх нього: 4 клітинки лягають,
  // 5 обрізається.
  const p = makePuzzle(['##..', '##..', '....', '....'], [[3, 3]]);
  const res = daily.replay(p, [{ roll: 0, r: 0, c: 0, rot: false }]);
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.breakdown.covered, 4);
  assert.strictEqual(res.breakdown.clipped, 5);
  assert.strictEqual(res.breakdown.usedArea, 9, 'площа кидка рахується цілком');

  let filled = 0;
  res.grid.forEach((v, i) => {
    if (v < 0) return;
    filled++;
    assert.strictEqual(p.mask[i], 1, `клітинка ${i} поза силуетом потрапила на поле`);
  });
  assert.strictEqual(filled, 4);
});

test('обрізане не займає місця — наступний кидок стає туди вільно', () => {
  // Два прямокутники перетинаються ЛИШЕ поза силуетом. Раніше другий
  // хід був би накладанням, тепер обрізане просто не існує.
  const p = makePuzzle(['#...', '....', '..#.', '....'], [[2, 2], [2, 2]]);
  const res = daily.replay(p, [
    { roll: 0, r: 0, c: 0, rot: false },
    { roll: 1, r: 1, c: 1, rot: false },
  ]);
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.breakdown.covered, 2);
  assert.strictEqual(res.breakdown.clipped, 6);
});

test('хід повз силует відхиляється, а не з’їдає кидок', () => {
  const p = makePuzzle(['##..', '##..', '....', '....'], [[2, 2], [2, 2]]);
  const res = daily.replay(p, [{ roll: 0, r: 2, c: 2, rot: false }]);
  assert.ok(!res.ok);
  assert.match(res.error, /силует/);
});

test('пропуск кидка вигідніший за хід у порожнечу', () => {
  // Саме тому хід повз силует і заборонений: інакше ним можна було б
  // безкоштовно уникати skipPenalty.
  const p = makePuzzle(['##..', '##..', '....', '....'], [[2, 2], [2, 2]]);
  const skipped = daily.replay(p, [{ roll: 0, r: 0, c: 0, rot: false }]);
  assert.ok(skipped.ok, skipped.error);
  assert.strictEqual(skipped.breakdown.skipped, 1);
  assert.strictEqual(skipped.breakdown.parts.skipPts, daily.SCORE.skipPenalty);
});

test('ідеальне замощення — повне покриття без обрізань', () => {
  const p = makePuzzle(['####', '####', '....', '....'], [[2, 4]]);
  const res = daily.replay(p, [{ roll: 0, r: 0, c: 0, rot: false }]);
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.breakdown.covered, 8);
  assert.strictEqual(res.breakdown.clipped, 0);
  assert.strictEqual(res.breakdown.perfect, true);
  assert.strictEqual(res.breakdown.parts.perfectPts, daily.SCORE.perfectBonus);
});

test('повне покриття з обрізанням ідеальним не рахується', () => {
  // Силует накрито весь, але 4 клітинки кидка пропали дарма.
  const p = makePuzzle(['####', '####', '....', '....'], [[3, 4]]);
  const res = daily.replay(p, [{ roll: 0, r: 0, c: 0, rot: false }]);
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.breakdown.coverage, 1);
  assert.strictEqual(res.breakdown.clipped, 4);
  assert.strictEqual(res.breakdown.perfect, false);
  assert.strictEqual(res.breakdown.parts.clippedPts, 4 * daily.SCORE.perClipped);
});

test('обрізання коштує дешевше за покриття, але не безкоштовне', () => {
  const p = makePuzzle(['##..', '##..', '....', '....'], [[2, 2], [3, 3]]);
  const clean = daily.replay(p, [{ roll: 0, r: 0, c: 0, rot: false }]);
  const wasteful = daily.replay(p, [{ roll: 1, r: 0, c: 0, rot: false }]);
  assert.ok(clean.ok && wasteful.ok);
  assert.strictEqual(clean.breakdown.covered, wasteful.breakdown.covered);
  assert.ok(
    clean.score > wasteful.score,
    `марнотратний хід не покараний: ${wasteful.score} проти ${clean.score}`
  );
});

test('на справжній добі жодна клітинка поза силуетом не заповнюється', () => {
  const res = daily.replay(puzzle, solve(puzzle));
  assert.ok(res.ok, res.error);
  res.grid.forEach((v, i) => {
    if (v >= 0) assert.strictEqual(puzzle.mask[i], 1, `клітинка ${i} поза силуетом`);
  });
  assert.strictEqual(res.breakdown.covered, res.grid.filter((v) => v >= 0).length);
});

test('бал не перевищує теоретичної стелі', () => {
  const res = daily.replay(puzzle, solve(puzzle));
  assert.ok(res.score <= puzzle.maxScore, `${res.score} > ${puzzle.maxScore}`);
});

test('старий запис без нових полів не ламає таблицю лідерів', () => {
  // tools/seed.js і спроби, надіслані до зміни правил, зберігають
  // розклад іншої форми — читання має це переживати.
  const dayKey = '2019-09-09';
  const db = store.get();
  db.daily[dayKey] = {
    entries: {
      legacy: {
        profileId: 'legacy', name: 'Старий запис', clanId: null, score: 4200,
        breakdown: { coverage: 0.77, perfect: false, overflow: 12 },
        moves: [], at: 1,
      },
      ancient: {
        profileId: 'ancient', name: 'Зовсім старий', clanId: null, score: 100,
        moves: [], at: 2,
      },
    },
  };
  const lb = daily.leaderboard(dayKey, { around: 'ancient' });
  assert.strictEqual(lb.total, 2);
  assert.strictEqual(lb.top[0].coverage, 0.77);
  assert.strictEqual(lb.top[1].coverage, 0);
  assert.strictEqual(lb.top[1].perfect, false);
  assert.strictEqual(lb.you.rank, 2);
});

// ═══════════════════════════════════════════════════════════════
console.log(`\n${'─'.repeat(56)}`);
console.log(`\x1b[1mПідсумок:\x1b[0m ${passed} пройдено, ${failed} провалено`);
if (failed > 0) {
  console.log('\nПровалені тести:');
  failures.forEach((f) => console.log(`  • ${f.name}\n    ${f.err.stack.split('\n')[0]}`));
  process.exit(1);
}
console.log('\x1b[32mВсе гаразд ✅\x1b[0m');
