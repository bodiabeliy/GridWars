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

const puzzle = daily.getPuzzle(profiles.utcDayKey());

test('легальне рішення проходить перевірку', () => {
  const res = daily.replay(puzzle, solve(puzzle));
  assert.ok(res.ok, res.error);
  assert.ok(res.score > 0, 'нульовий бал за осмислене рішення');
  assert.ok(res.breakdown.coverage > 0.5, `покриття лише ${res.breakdown.coverage}`);
});

test('повторне використання кидка відхиляється', () => {
  const res = daily.replay(puzzle, [
    { roll: 0, r: 0, c: 0, rot: false },
    { roll: 0, r: 8, c: 8, rot: false },
  ]);
  assert.ok(!res.ok);
  assert.match(res.error, /двічі/);
});

test('накладання відхиляється', () => {
  const res = daily.replay(puzzle, [
    { roll: 0, r: 0, c: 0, rot: false },
    { roll: 1, r: 0, c: 0, rot: false },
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
    { roll: 0, r: 0, c: 0, rot: false },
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
  const tgt = battle.getTarget(ev.id, ev.size);
  const size = ev.size;

  // МАЛИЙ КЛАН: 20 людей, усі 20 працюють, малюють точно за ціллю.
  const small = makeClan('SML', 'Малий загін', 20);
  const smallBoard = battle.getBoard(ev, small.clan.id, { create: true });
  let idx = 0;
  for (let i = 0; i < tgt.pixels.length; i++) {
    if (tgt.pixels[i] === -1) continue;
    const r = Math.floor(i / size);
    const c = i % size;
    paintDirect(smallBoard, size, r, c, 1, 1, tgt.pixels[i], small.members[idx % 20].id, i * 10);
    idx++;
  }

  // ВЕЛИКИЙ КЛАН: 200 людей, працюють лише 40, мажуть абияк —
  // накривають ту саму площу, але з помилками й поверх одне одного.
  const big = makeClan('BIG', 'Велика орда', 200);
  const bigBoard = battle.getBoard(ev, big.clan.id, { create: true });
  let j = 0;
  for (let i = 0; i < tgt.pixels.length; i++) {
    if (tgt.pixels[i] === -1) continue;
    const r = Math.floor(i / size);
    const c = i % size;
    // Кожен третій піксель — неправильного кольору.
    const color = j % 3 === 0 ? (tgt.pixels[i] + 1) % tgt.palette.length : tgt.pixels[i];
    paintDirect(bigBoard, size, r, c, 1, 1, color, big.members[j % 40].id, i * 4);
    j++;
  }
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
console.log(`\n${'─'.repeat(56)}`);
console.log(`\x1b[1mПідсумок:\x1b[0m ${passed} пройдено, ${failed} провалено`);
if (failed > 0) {
  console.log('\nПровалені тести:');
  failures.forEach((f) => console.log(`  • ${f.name}\n    ${f.err.stack.split('\n')[0]}`));
  process.exit(1);
}
console.log('\x1b[32mВсе гаразд ✅\x1b[0m');
