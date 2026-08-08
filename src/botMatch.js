'use strict';
/**
 * ПЕРЕВІРКА ОФЛАЙН-МАТЧІВ ІЗ БОТОМ.
 *
 * Гру з ботом тепер можна грати без мережі: правила виконуються у
 * браузері, а результат чекає в черзі до появи звʼязку. Проблема
 * очевидна — клієнт, який рахує сам себе, рахує на свою користь.
 *
 * ── ЯК ЦЕ ЗАКРИТО ────────────────────────────────────────────────
 * Клієнт НЕ надсилає рахунок. Він надсилає сід і список ходів, а
 * сервер програє матч заново своїм кодом і рахує сам. Це той самий
 * підхід, що й у щоденному виклику (daily.replay), і причина та сама:
 * єдине, чому можна вірити, — це власні обчислення.
 *
 * Щоб переграти матч, детермінованим має бути все:
 *   кубики    — createRng(`${seed}:dice:${n}`)
 *   зони      — createRng(`${seed}:zones`)
 *   ходи бота — createRng(`${seed}:bot:${n}`)
 * Саме заради останнього gameCore.findBestMove отримав параметр rnd:
 * з Math.random() всередині сервер порахував би інші ходи бота й
 * відхилив би чесний матч.
 *
 * Посів на кожен хід окремо (`:dice:5`), а не один потік на матч —
 * розсинхрон в одному ході не тягне за собою всі наступні, і в
 * помилці одразу видно номер ходу.
 *
 * ── ЩО ЛИШАЄТЬСЯ ВІДКРИТИМ ───────────────────────────────────────
 * Сід обирає клієнт, тож теоретично можна перебирати сіди, шукаючи
 * вигідні кубики. Це дорого й повільно, а виграш обмежений денною
 * стелею PvP-очок, тому поки лишаємо; поле seedSource у записі
 * збережено, щоб колись відрізнити серверні сіди від клієнтських.
 */

const { createRng } = require('./rng');
const {
  calcGridSide,
  generateBonusZones,
  canPlace,
  applyPlacement,
  findBestMove,
  hasAnyPlacement,
  BONUS_MINE,
  BONUS_BLOCK,
} = require('./gameCore');

const MAX_ROUNDS = 12;
const MAX_MOVES = 64;
// Матч, надісланий із запізненням на тиждень, уже нікому не цікавий,
// а от вікно для повторного надсилання старих записів варто закрити.
const MAX_AGE_MS = 7 * 86400000;

// ═══════════════════════════════════════════════════════════════
// ДЕТЕРМІНОВАНІ ДЖЕРЕЛА
// ═══════════════════════════════════════════════════════════════
function diceFor(seed, turn) {
  const rng = createRng(`${seed}:dice:${turn}`);
  return [1 + Math.floor(rng.float() * 6), 1 + Math.floor(rng.float() * 6)];
}

function botRnd(seed, turn) {
  const rng = createRng(`${seed}:bot:${turn}`);
  return () => rng.float();
}

function zonesFor(seed, side, players) {
  const rng = createRng(`${seed}:zones`);
  return generateBonusZones(side, players, () => rng.float());
}

// ═══════════════════════════════════════════════════════════════
// ПЕРЕГРАВАННЯ
// ═══════════════════════════════════════════════════════════════

/**
 * @param {object} record запис матчу з клієнтської черги
 * @returns {{ok:boolean, error?:string, scores?:number[], rank?:number, ...}}
 */
function replay(record) {
  const seed = String(record?.seed || '');
  if (!seed || seed.length > 120) return { ok: false, error: 'Некоректний сід матчу' };

  const rounds = Number(record.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) {
    return { ok: false, error: 'Некоректна кількість раундів' };
  }

  const moves = Array.isArray(record.moves) ? record.moves : null;
  if (!moves) return { ok: false, error: 'Немає списку ходів' };
  if (moves.length > MAX_MOVES) return { ok: false, error: 'Забагато ходів' };

  // Рівно двоє: людина і бот. Інші конфігурації офлайн не існують,
  // і приймати їх «про запас» означало б відкрити невідомий шлях.
  const players = Array.isArray(record.players) ? record.players : [];
  if (players.length !== 2) return { ok: false, error: 'Матч має бути на двох' };

  /**
   * Місця жорстко закріплені: людина завжди перша, бот другий.
   *
   * Не формальність. Якби сторони можна було підписати як завгодно,
   * клієнт розіграв би обидві сторони ходами бота (вони ж детерміновані
   * й проходять перевірку), подивився, кому випали кращі кубики, і
   * назвав «людиною» того, хто набрав більше. Перевірка ходів бота такий
   * матч не спіймала б — обидві сторони грали «як бот».
   *
   * Клієнт і так завжди шле саме такий порядок, тож обмеження нічого не
   * ламає, а ступінь свободи прибирає повністю.
   */
  const humanSlot = 0;
  const botSlot = 1;
  if (players[humanSlot]?.kind !== 'human' || players[botSlot]?.kind !== 'bot') {
    return { ok: false, error: 'Перший за столом — гравець, другий — бот' };
  }

  const side = calcGridSide(2, rounds);
  // Клієнт присилає side окремо саме для того, щоб розбіжність у версії
  // правил впала тут, а не перетворилась на матч за іншими правилами.
  if (Number(record.side) !== side) {
    return { ok: false, error: `Розмір поля не збігається: очікували ${side}` };
  }

  // Рівно та сама структура, яку будує rooms.js: правила застосовує
  // спільний gameCore, тож офлайн-матч рахується тим самим кодом,
  // що й онлайновий. Розбіжність у правилах між режимами була б
  // джерелом суперечок, які неможливо відтворити.
  const gs = {
    side,
    nP: 2,
    nR: rounds,
    grid: new Array(side * side).fill(-1),
    bonusMap: zonesFor(seed, side, 2),
    scores: [0, 0],
    cells: [0, 0],
    history: [[], []],
    currentPlayer: 0,
    currentRound: 1,
    turnsDone: 0,
    dice: [0, 0],
    phase: 'roll',
  };
  const events = { mine: [0, 0], block: [0, 0] };

  const totalTurns = rounds * 2;
  let cursor = 0;

  for (let turn = 0; turn < totalTurns; turn++) {
    const slot = turn % 2;
    const [d1, d2] = diceFor(seed, turn);
    const canMove = hasAnyPlacement(gs.grid, side, d1, d2, slot);
    const move = moves[cursor];

    if (!canMove) {
      // Пропуск за відсутності легальних ходів клієнт може як прислати,
      // так і не прислати — обидва варіанти чесні, тож приймаємо обидва.
      if (move && Number(move.n) === turn && move.type === 'skip') cursor++;
      continue;
    }

    if (!move) return { ok: false, error: `Хід ${turn} відсутній` };
    if (Number(move.n) !== turn) {
      return { ok: false, error: `Порушено порядок ходів на ${turn}` };
    }
    if (Number(move.slot) !== slot) {
      return { ok: false, error: `Хід ${turn} приписано не тому гравцю` };
    }
    cursor++;

    // Кубики продубльовані в записі навмисно: розбіжність означає, що
    // клієнт грав за іншими числами, і матч треба відхилити гучно,
    // а не мовчки перерахувати за своїми.
    const declared = Array.isArray(move.dice) ? move.dice.map(Number) : null;
    if (!declared || declared[0] !== d1 || declared[1] !== d2) {
      return { ok: false, error: `Хід ${turn}: кубики не збігаються` };
    }

    if (move.type === 'skip') {
      // Добровільний пропуск дозволений ЛЮДИНІ й заборонений БОТУ.
      //
      // Онлайнова гра (rooms.js, 'skip_turn') приймає пропуск будь-коли,
      // і офлайн має поводитись так само — інакше та сама кнопка в тому
      // самому режимі то працює, то знищує весь матч. Для гравця це
      // чистий програш очок, тож жодної вигоди тут немає.
      //
      // А от пропуск за бота — навпаки: змусивши бота стояти, клієнт
      // лишає собі більше місця. Тому боту пропуск дозволений рівно
      // тоді, коли в нього справді не було ходу, — а це вже перевірено
      // гілкою !canMove вище.
      if (slot === botSlot) {
        return { ok: false, error: `Хід ${turn}: бот не мав права пропускати` };
      }
      continue;
    }

    const r = Number(move.r);
    const c = Number(move.c);
    const w = Number(move.w);
    const h = Number(move.h);
    if (![r, c, w, h].every(Number.isInteger)) {
      return { ok: false, error: `Хід ${turn}: некоректні координати` };
    }
    // Прямокутник має відповідати кубикам в одній із двох орієнтацій.
    const fits = (w === d1 && h === d2) || (w === d2 && h === d1);
    if (!fits) return { ok: false, error: `Хід ${turn}: розміри не відповідають кубикам` };

    if (slot === botSlot) {
      // Бот не має «грати погано на замовлення»: клієнт, який змусив би
      // бота ходити мимо, лишає людині більше місця. Тому перевіряємо
      // не легальність ходу бота, а його ТОЧНУ відповідність нашому.
      const expected = findBestMove(gs.grid, side, d1, d2, slot, botRnd(seed, turn));
      if (!expected) return { ok: false, error: `Хід ${turn}: бот не мав ходу` };
      if (expected.r !== r || expected.c !== c || expected.w !== w || expected.h !== h) {
        return { ok: false, error: `Хід ${turn}: хід бота підроблено` };
      }
    }

    if (!canPlace(gs.grid, side, r, c, w, h, slot)) {
      return { ok: false, error: `Хід ${turn}: недопустиме розміщення` };
    }

    // applyPlacement бере кубики з gs.dice — саме звідти рахується
    // базова вартість ходу, тож виставляємо їх перед кожним застосуванням.
    gs.dice = [d1, d2];
    const res = applyPlacement(gs, slot, r, c, w, h);
    if (res.event?.type === 'mine' || res.event?.type === 'both') events.mine[slot]++;
    if (res.event?.type === 'block' || res.event?.type === 'both') events.block[slot]++;
  }

  if (cursor !== moves.length) {
    return { ok: false, error: 'У записі є зайві ходи' };
  }

  const humanScore = gs.scores[humanSlot];
  const botScore = gs.scores[botSlot];

  return {
    ok: true,
    side,
    scores: gs.scores.slice(),
    humanSlot,
    botSlot,
    score: humanScore,
    opponentScore: botScore,
    // Нічия зараховується як перше місце: у PvP-шкалі різниця між
    // 1 і 2 місцем — 10 RP, і карати за нічию тим самим, чим за програш,
    // було б різкіше, ніж вона того варта.
    rank: humanScore >= botScore ? 1 : 2,
    draw: humanScore === botScore,
    won: humanScore > botScore,
    cells: gs.cells[humanSlot],
    blocks: events.block[humanSlot],
    mines: events.mine[humanSlot],
  };
}

/** Поверхнева перевірка форми запису — до того, як витрачати час на реплей. */
function validateShape(record) {
  if (!record || typeof record !== 'object') return 'Порожній запис';
  if (record.mode !== 'pvp_bot') return 'Невідомий режим матчу';
  const key = String(record.idempotencyKey || '');
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(key)) return 'Некоректний ключ ідемпотентності';
  const finishedAt = Number(record.finishedAt);
  if (!Number.isFinite(finishedAt)) return 'Немає часу завершення';
  // Годинник клієнта може відставати або поспішати, тож допускаємо
  // невеликий запас у майбутнє замість жорсткого «не пізніше зараз».
  if (finishedAt > Date.now() + 86400000) return 'Час завершення в майбутньому';
  if (Date.now() - finishedAt > MAX_AGE_MS) return 'Матч застарий для зарахування';
  return null;
}

module.exports = {
  MAX_AGE_MS,
  MAX_MOVES,
  MAX_ROUNDS,
  diceFor,
  zonesFor,
  botRnd,
  replay,
  validateShape,
  BONUS_MINE,
  BONUS_BLOCK,
};
