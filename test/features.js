'use strict';
/**
 * Тести нового HTTP-шару проти живого сервера:
 * клани (запрошення, заявки, видимість), аватарки, офлайн-матчі з ботом,
 * підтвердження пошти й денний ліміт кидків у Pixel Art Battle.
 *
 * Запуск:
 *   PORT=3111 node server.js      # .env уже має PLOSHA_ADMIN_EMAILS,
 *                                 # PLOSHA_TRUST_PROXY=1, REGISTER_LIMIT=300
 *   node test/features.js
 *
 * ── ЧОМУ ТУТ Є ВНУТРІШНЬОПРОЦЕСНІ ПЕРЕВІРКИ ──────────────────────
 * Три властивості неможливо довести ззовні, не прорізавши чорний хід у
 * продакшн-коді: протермінований запис у черзі (живе тиждень), код
 * підтвердження пошти (сервер його не віддає — і правильно робить) та
 * байти понад MAX_BYTES (їх раніше відсікає ліміт тіла express.json).
 * Такі випадки ганяються тими самими модулями просто в цьому процесі —
 * але на ОКРЕМІЙ базі, заданій нижче. Живий сервер від них не залежить,
 * і жодного тестового ендпоінта в сервері не зʼявляється.
 */

// Ізольована база для внутрішньопроцесних перевірок. Має стояти ДО
// першого require зі src/: store, auth і rating читають оточення
// на етапі завантаження модуля.
process.env.PLOSHA_DATA_DIR = `/tmp/plosha-features-${process.pid}`;
process.env.PLOSHA_REGISTER_LIMIT = process.env.PLOSHA_REGISTER_LIMIT || '300';
require('fs').rmSync(process.env.PLOSHA_DATA_DIR, { recursive: true, force: true });
// Прибираємо саме на виході: store пише з затримкою, тож видалення
// посеред роботи теку просто відтворило б.
process.on('exit', () => {
  require('fs').rmSync(process.env.PLOSHA_DATA_DIR, { recursive: true, force: true });
});

const http = require('http');
const zlib = require('zlib');

const botMatch = require('../src/botMatch');
const core = require('../src/gameCore');
const rating = require('../src/rating');
const uploads = require('../src/uploads');
const battleModule = require('../src/pixelBattle');
const authModule = require('../src/auth');
const clansModule = require('../src/clans');
const rankingsModule = require('../src/rankings');
const localStore = require('../src/store');

const PORT = process.env.PORT || 3111;
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'TestoveSlovo7';

let pass = 0;
let fail = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}
function section(t) {
  console.log(`\n\x1b[1m${t}\x1b[0m`);
}

const RUN = Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
// Смуга адрес своя на кожен запуск: ліміт реєстрацій рахується на IP і
// живе годину, тож повторні прогони не мають з'їдати одну й ту саму квоту.
const IP_BAND = 40 + Math.floor(Math.random() * 200);
let ipCounter = 0;
const freshIp = () => `10.${IP_BAND}.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`;
const freshEmail = (tag) => `${tag}.${RUN}.${ipCounter}@example.com`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Теги живуть у глобальному просторі імен сервера, тож повторний запуск
// на тій самій базі мусить брати нові — інакше друга спроба падає на
// «тег уже зайнятий», а не на справжній помилці.
const TAG_BASE = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0').toUpperCase();
let tagCounter = 0;
const freshTag = () => `${TAG_BASE}${(tagCounter++).toString(36).toUpperCase()}`;

/** Клієнт із власним банком кук — окремий «браузер» зі своїм IP. */
function client(ip = freshIp()) {
  const jar = new Map();
  return {
    ip,
    jar,
    profile: null,
    async req(method, path, body, extraHeaders = {}) {
      const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...extraHeaders };
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(BASE + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = raw.split(';');
        const eq = pair.indexOf('=');
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v || /Max-Age=0/i.test(raw)) jar.delete(k);
        else jar.set(k, v);
      }
      let json = null;
      try { json = await res.json(); } catch { /* не JSON */ }
      return { status: res.status, body: json || {} };
    },
    get(p, h) { return this.req('GET', p, undefined, h); },
    post(p, b, h) { return this.req('POST', p, b === undefined ? {} : b, h); },
  };
}

/** Зареєстрований гравець із заповненим профілем і кодом друга. */
async function player(tag, name) {
  const c = client();
  const reg = await c.post('/api/auth/register', {
    email: freshEmail(tag), password: PASSWORD, name: name || tag,
  });
  if (!reg.body.ok) throw new Error(`Не вдалося зареєструвати ${tag}: ${reg.body.error}`);
  c.profile = reg.body.profile;
  const mine = await c.get('/api/clans/mine');
  c.friendCode = mine.body.friendCode;
  return c;
}

/**
 * Сирий GET без нормалізації шляху.
 *
 * fetch() згортає «..» ще в парсері URL, тобто перевіряв би не сервер, а
 * власний клієнт. http.request шле path як є — саме це й потрібно, щоб
 * дізнатися, що робить express зі спробою вийти за теку.
 */
function rawGet(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'localhost', port: PORT, method: 'GET', path: rawPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ═══════════════════════════════════════════════════════════════
// СПРАВЖНІ PNG
// ═══════════════════════════════════════════════════════════════

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}

/**
 * Справжній PNG (RGB, 8 біт).
 *   noise — нестисливі байти: потрібні, щоб перевірити поріг MAX_BYTES;
 *   solid — суцільна заливка: великі СТОРОНИ при крихітному розмірі,
 *           інакше перевірка MAX_SIDE спрацювала б після перевірки ваги.
 */
function makePng(w, h, { noise = false, solid = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // глибина
  ihdr[9] = 2;   // truecolor
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  if (!solid) {
    for (let y = 0; y < h; y++) {
      const off = y * stride;
      for (let x = 0; x < w; x++) {
        const i = off + 1 + x * 3;
        if (noise) {
          raw[i] = (Math.random() * 256) | 0;
          raw[i + 1] = (Math.random() * 256) | 0;
          raw[i + 2] = (Math.random() * 256) | 0;
        } else {
          raw[i] = (x * 17) & 255;
          raw[i + 1] = (y * 29) & 255;
          raw[i + 2] = 0xbf;
        }
      }
    }
  }
  const idat = zlib.deflateSync(raw, { level: noise ? 0 : 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const dataUrl = (buf, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;

// ═══════════════════════════════════════════════════════════════
// ЧЕСНИЙ МАТЧ ІЗ БОТОМ
// ═══════════════════════════════════════════════════════════════

/**
 * Грає справжній матч тими самими модулями, що й сервер, і повертає
 * запис у форматі клієнтської черги.
 *
 * Ходи бота беруться ВИКЛЮЧНО з findBestMove із серверним посівом —
 * інакше сервер під час реплею отримав би інші ходи й чесно відхилив би
 * чесний матч. Ходи людини — теж findBestMove, але зі своїм генератором:
 * сервер їх не звіряє, лише перевіряє легальність.
 */
function playHonestMatch(seed, rounds, key, { humanSkipsTurn = null } = {}) {
  const side = core.calcGridSide(2, rounds);
  const gs = {
    side,
    nP: 2,
    nR: rounds,
    grid: new Array(side * side).fill(-1),
    bonusMap: botMatch.zonesFor(seed, side, 2),
    scores: [0, 0],
    cells: [0, 0],
    history: [[], []],
    currentPlayer: 0,
    currentRound: 1,
    turnsDone: 0,
    dice: [0, 0],
    phase: 'roll',
  };
  const moves = [];
  // Для перевірки «недопустиме розміщення» треба клітинка, яка на момент
  // ходу ТОЧНО зайнята. Запамʼятовуємо її під час чесного прогону.
  const occupied = [];
  let humanRnd = 0;

  for (let turn = 0; turn < rounds * 2; turn++) {
    const slot = turn % 2;
    const [d1, d2] = botMatch.diceFor(seed, turn);
    if (!core.hasAnyPlacement(gs.grid, side, d1, d2, slot)) {
      moves.push({ n: turn, slot, type: 'skip', dice: [d1, d2] });
      occupied.push(null);
      continue;
    }
    // Добровільний пропуск має бути СИГРАНИЙ, а не вписаний заднім числом:
    // порожній хід змінює поле, тож усі наступні ходи бота стають іншими.
    if (slot === 0 && turn === humanSkipsTurn) {
      moves.push({ n: turn, slot, type: 'skip', dice: [d1, d2] });
      occupied.push(null);
      continue;
    }
    const mv = slot === 1
      ? core.findBestMove(gs.grid, side, d1, d2, slot, botMatch.botRnd(seed, turn))
      : core.findBestMove(gs.grid, side, d1, d2, slot, () => { humanRnd += 0.37; return humanRnd % 1; });

    let taken = null;
    for (let i = 0; i < gs.grid.length && !taken; i++) {
      if (gs.grid[i] < 0) continue;
      const r = Math.floor(i / side);
      const c = i % side;
      if (r + mv.h <= side && c + mv.w <= side) taken = { r, c };
    }
    occupied.push(taken);

    moves.push({ n: turn, slot, dice: [d1, d2], r: mv.r, c: mv.c, w: mv.w, h: mv.h });
    gs.dice = [d1, d2];
    core.applyPlacement(gs, slot, mv.r, mv.c, mv.w, mv.h);
  }

  return {
    occupied,
    record: {
      mode: 'pvp_bot',
      seed,
      rounds,
      side,
      players: [{ kind: 'human' }, { kind: 'bot' }],
      moves,
      finishedAt: Date.now() - 5000,
      idempotencyKey: key,
      seedSource: 'client',
    },
  };
}

/** Чесний матч, у якому людина ПЕРЕМАГАЄ. Кубики вирішує сід — перебираємо. */
function honestWin(prefix) {
  for (let i = 0; i < 60; i++) {
    const built = playHonestMatch(`${prefix}-${i}`, 6, `${prefix}-${i}-${RUN}`.slice(0, 60));
    const verdict = botMatch.replay(built.record);
    if (verdict.ok && verdict.rank === 1 && !verdict.draw) return { ...built, verdict };
  }
  throw new Error('не знайшовся сід із перемогою людини');
}

/** Чесний матч, у якому людина ПРОГРАЄ. */
function honestLoss(prefix) {
  for (let i = 0; i < 60; i++) {
    const built = playHonestMatch(`${prefix}-${i}`, 6, `${prefix}-${i}-${RUN}`.slice(0, 60));
    const verdict = botMatch.replay(built.record);
    if (verdict.ok && verdict.rank === 2) return { ...built, verdict };
  }
  throw new Error('не знайшовся сід із поразкою людини');
}

const clone = (o) => JSON.parse(JSON.stringify(o));
let keySeq = 0;
const freshKey = (label) => `${label}-${RUN}-${++keySeq}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);

/** Розвʼязок щоденного виклику — щоб надсилати щось осмислене. */
function solveDaily(p) {
  const n = p.size;
  const g = new Int8Array(n * n).fill(-1);
  const moves = [];
  p.rolls.forEach(([d1, d2], ri) => {
    let best = null;
    let bs = 0;
    for (const rot of d1 === d2 ? [false] : [false, true]) {
      const w = rot ? d1 : d2;
      const h = rot ? d2 : d1;
      for (let r = 0; r + h <= n; r++) {
        for (let c = 0; c + w <= n; c++) {
          let free = true;
          for (let dr = 0; dr < h && free; dr++) {
            for (let dc = 0; dc < w && free; dc++) if (g[(r + dr) * n + c + dc] >= 0) free = false;
          }
          if (!free) continue;
          let s = 0;
          for (let dr = 0; dr < h; dr++) {
            for (let dc = 0; dc < w; dc++) {
              const i = (r + dr) * n + c + dc;
              s += p.mask[i] ? 1 : -1.6;
              if (p.zones[i] === 1) s -= 3;
              if (p.zones[i] === 2) s += 2;
            }
          }
          if (s > bs) { bs = s; best = { r, c, rot, w, h }; }
        }
      }
    }
    if (best) {
      for (let dr = 0; dr < best.h; dr++) {
        for (let dc = 0; dc < best.w; dc++) g[(best.r + dr) * n + best.c + dc] = 1;
      }
      moves.push({ roll: ri, r: best.r, c: best.c, rot: best.rot });
    }
  });
  return moves;
}

// ═══════════════════════════════════════════════════════════════
// ВИЧЕРПАННЯ ДЕННОЇ НОРМИ КИДКІВ
// ═══════════════════════════════════════════════════════════════

/**
 * Кидок списується при видачі, а наступний можливий лише після
 * перезарядки, тож 25 кидків місячної події — це дві хвилини реального
 * часу. Тому норму вичерпуємо ФОНОМ, паралельно з рештою перевірок, і
 * зчитуємо результат наприкінці.
 */
async function exhaustRolls() {
  const out = { steps: [], error: null };
  try {
    const c = await player('roller', 'Кидальник');
    const tag = freshTag();
    const made = await c.post('/api/clans', { name: 'Кидки', tag });
    if (!made.body.ok) throw new Error(`клан не створився: ${made.body.error}`);

    const view0 = await c.get('/api/battle?period=monthly');
    const event = view0.body.event;
    out.eventId = event.id;
    out.boardBeforeFirstRoll = event.myBoard;
    out.limitFromEvent = event.rollLimitPerDay;
    out.economy = event.economy;
    out.battleJson = JSON.stringify(view0.body);

    const cooldown = event.cooldownMs + 200;
    const paint = () => c.post('/api/battle/paint', { eventId: event.id, r: 0, c: 0, rot: false, color: 0 });

    const r1 = await c.post('/api/battle/roll', { eventId: event.id });
    if (!r1.body.ok) throw new Error(`перший кидок не вдався: ${r1.body.error}`);
    out.first = r1.body;
    // Ключова властивість: доки кидок не намальовано, повторний виклик
    // мусить віддати ТІ САМІ кубики й нічого не списати. Інакше ліміт
    // обходиться перекиданням до 6×6.
    out.repeat = (await c.post('/api/battle/roll', { eventId: event.id })).body;
    out.afterFirst = (await c.get('/api/battle?period=monthly')).body.event.myBoard.rolls;
    out.pendingDice = (await c.get('/api/battle?period=monthly')).body.event.myBoard.pendingDice;
    await paint();

    const limit = out.afterFirst.limit;
    // Перевіряємо, що доба UTC не переріже цикл посередині.
    if (Date.now() + (limit + 1) * cooldown > out.afterFirst.resetsAt) {
      out.skipped = 'доба UTC зміниться посеред циклу';
      return out;
    }

    for (let i = 2; i <= limit; i++) {
      await sleep(cooldown);
      const r = await c.post('/api/battle/roll', { eventId: event.id });
      if (!r.body.ok) throw new Error(`кидок ${i} відхилено: ${r.body.error}`);
      if (i === 2) out.afterSecond = (await c.get('/api/battle?period=monthly')).body.event.myBoard.rolls;
      await paint();
    }

    await sleep(cooldown);
    out.over = await c.post('/api/battle/roll', { eventId: event.id });
    out.finalBoard = (await c.get('/api/battle?period=monthly')).body.event.myBoard;
  } catch (err) {
    out.error = err.message;
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════
(async () => {
  const probe = await fetch(`${BASE}/api/admin/whoami`).catch(() => null);
  if (!probe || !probe.ok) {
    console.log(`\n⚠️  Сервер на ${BASE} не відповідає. Запусти: PORT=${PORT} node server.js`);
    process.exit(1);
  }

  // Вичерпання норми кидків стартує одразу й тікає у фон: воно впирається
  // в перезарядку, а не в сервер.
  const rollsPromise = exhaustRolls();

  // ═══════════════════════════════════════════════════════════════
  section('Вступ до клану: заявка замість перепустки');

  const leader = await player('leader', 'Лідерка');
  const TAG = freshTag();
  const created = await leader.post('/api/clans', { name: `Форпост ${TAG}`, tag: TAG });
  ok('клан створюється', created.body.ok, created.body.error || `[${TAG}]`);
  ok('засновник бачить себе лідером', created.body.clan?.isLeader === true
    && created.body.clan?.viewerRole === 'leader');
  ok('нові двері зачинені за замовчуванням', created.body.clan?.openJoin === false);

  const applicant = await player('applicant', 'Прохач');
  const applied = await applicant.post('/api/clans/join', { tag: TAG, message: 'Візьміть мене' });
  ok('вступ за тегом більше не миттєвий', applied.body.ok && applied.body.joined === false,
    `joined=${applied.body.joined}`);
  ok('замість вступу зʼявляється заявка', applied.body.pending === true && !!applied.body.request?.id);
  ok('заявка несе повідомлення прохача', applied.body.request?.message === 'Візьміть мене');

  const applicantMine = await applicant.get('/api/clans/mine');
  ok('прохач лишається без клану', applicantMine.body.clan === null);
  ok('прохач бачить власну заявку в черзі', applicantMine.body.outgoing?.length === 1,
    `${applicantMine.body.outgoing?.length}`);
  ok('заявка вказує на потрібний клан', applicantMine.body.outgoing?.[0]?.clan?.tag === TAG);

  const twice = await applicant.post('/api/clans/join', { tag: TAG });
  ok('повторна заявка відхиляється', twice.status === 400 && /вже надіслано/i.test(twice.body.error || ''),
    twice.body.error);

  const leaderMine1 = await leader.get('/api/clans/mine');
  const queued = leaderMine1.body.clan?.requests || [];
  ok('керівництво бачить чергу заявок', queued.length === 1, `${queued.length}`);
  ok('у заявці видно, хто стукає', queued[0]?.profileId === applicant.profile.id
    && queued[0]?.name === 'Прохач');

  const approved = await leader.post('/api/clans/request/approve', { requestId: queued[0].id });
  ok('лідер приймає заявку', approved.body.ok, approved.body.error || '');
  const applicantAfter = await applicant.get('/api/clans/mine');
  ok('прохач став учасником', applicantAfter.body.clan?.tag === TAG
    && applicantAfter.body.clan?.viewerRole === 'member');
  ok('задоволена заявка зникає з черги прохача', applicantAfter.body.outgoing?.length === 0);

  // ═══════════════════════════════════════════════════════════════
  section('Відчинений клан пускає одразу');

  const openTag = freshTag();
  const openLeader = await player('openlead', 'Гостинний');
  const openMade = await openLeader.post('/api/clans', { name: 'Відчинені', tag: openTag, openJoin: true });
  ok('openJoin приймається при створенні', openMade.body.clan?.openJoin === true);

  const walkin = await player('walkin', 'Зайшов');
  const walked = await walkin.post('/api/clans/join', { tag: openTag });
  ok('у відчиненому клані тег знову перепустка', walked.body.ok && walked.body.joined === true,
    `joined=${walked.body.joined}`);
  ok('заявка при цьому не створюється', !walked.body.pending && !walked.body.request);

  const closed = await openLeader.post('/api/clans/settings', { openJoin: false });
  ok('лідер зачиняє двері', closed.body.ok && closed.body.clan?.openJoin === false);
  const knocker = await player('knocker', 'Стукач');
  const knocked = await knocker.post('/api/clans/join', { tag: openTag });
  ok('після зачинення вступ знову стає заявкою', knocked.body.pending === true && !knocked.body.joined);

  // ═══════════════════════════════════════════════════════════════
  section('Запрошення за кодом друга');

  const invitee = await player('invitee', 'Запрошена');
  ok('код друга видається гравцю', /^[A-Z0-9]{6}$/.test(invitee.friendCode || ''), invitee.friendCode);

  const invited = await leader.post('/api/clans/invite', { code: invitee.friendCode });
  ok('лідер запрошує за кодом', invited.body.ok, invited.body.error || '');
  ok('запрошення повертається з чергою', invited.body.invite?.profileId === invitee.profile.id);

  const inviteeMine = await invitee.get('/api/clans/mine');
  const invitations = inviteeMine.body.invitations || [];
  ok('запрошений бачить запрошення у себе', invitations.length === 1, `${invitations.length}`);
  ok('у запрошенні видно клан і того, хто кликав',
    invitations[0]?.clan?.tag === TAG && invitations[0]?.invitedBy?.name === 'Лідерка');
  ok('термін запрошення — тиждень',
    Math.abs(invitations[0]?.expiresAt - Date.now() - clansModule.INVITE_TTL_MS) < 120000);

  const stranger = await player('stranger', 'Сторонній');
  const stolen = await stranger.post('/api/clans/invite/accept', { inviteId: invitations[0].id });
  ok('чуже запрошення не приймається за його id', stolen.status === 400
    && /не знайдено/i.test(stolen.body.error || ''), stolen.body.error);

  const accepted = await invitee.post('/api/clans/invite/accept', { inviteId: invitations[0].id });
  ok('прийняте запрошення вводить у клан', accepted.body.ok
    && accepted.body.clan?.tag === TAG, accepted.body.error || '');
  ok('після вступу черга запрошень порожня', (accepted.body.invitations || []).length === 0);

  section('Захисні запобіжники запрошень');
  const dupTarget = await player('duptarget', 'Двічі кликаний');
  const first = await leader.post('/api/clans/invite', { code: dupTarget.friendCode });
  ok('перше запрошення проходить', first.body.ok, first.body.error || '');
  const second = await leader.post('/api/clans/invite', { code: dupTarget.friendCode });
  ok('другого запрошення тому самому гравцю не буде',
    second.status === 400 && /вже надіслано/i.test(second.body.error || ''), second.body.error);

  const busy = await leader.post('/api/clans/invite', { code: invitee.friendCode });
  ok('гравця, що вже в клані, запросити не можна',
    busy.status === 400 && /(вже|уже) в клані/i.test(busy.body.error || ''), busy.body.error);

  const selfInvite = await leader.post('/api/clans/invite', { code: leader.friendCode });
  ok('власний код відхиляється', selfInvite.status === 400
    && /твій власний/i.test(selfInvite.body.error || ''), selfInvite.body.error);

  const shortCode = await leader.post('/api/clans/invite', { code: 'AB1' });
  ok('код неправильної довжини відхиляється', shortCode.status === 400
    && /6 символ/i.test(shortCode.body.error || ''), shortCode.body.error);

  const noSuch = await leader.post('/api/clans/invite', { code: 'ZZZZZZ' });
  ok('неіснуючий код не видає, що його немає в базі', noSuch.status === 400
    && /не знайдено/i.test(noSuch.body.error || ''), noSuch.body.error);

  const dupInvites = (await leader.get('/api/clans/mine')).body.clan.invites;
  const dupInvite = dupInvites.find((i) => i.profileId === dupTarget.profile.id);
  const revoked = await leader.post('/api/clans/invite/revoke', { inviteId: dupInvite.id });
  ok('лідер відкликає запрошення', revoked.body.ok, revoked.body.error || '');
  ok('відкликане зникає у запрошеного',
    ((await dupTarget.get('/api/clans/mine')).body.invitations || []).length === 0);
  const revokeAgain = await leader.post('/api/clans/invite/revoke', { inviteId: dupInvite.id });
  ok('повторне відкликання нічого не знаходить', revokeAgain.status === 400, revokeAgain.body.error);

  await leader.post('/api/clans/invite', { code: dupTarget.friendCode });
  const declineId = ((await dupTarget.get('/api/clans/mine')).body.invitations || [])[0]?.id;
  const declined = await dupTarget.post('/api/clans/invite/decline', { inviteId: declineId });
  ok('запрошений може відмовитись', declined.body.ok, declined.body.error || '');
  ok('відмова прибирає запрошення з черги клану',
    !((await leader.get('/api/clans/mine')).body.clan.invites || []).some((i) => i.id === declineId));

  // ═══════════════════════════════════════════════════════════════
  section('Права: рядовий і сторонній нічим не керують');

  const plain = applicant;            // звичайний учасник клану TAG
  const outsider = await player('outsider', 'Чужий');
  const bait = await player('bait', 'Приманка');

  const forbidden = [
    ['запросити', '/api/clans/invite', { code: bait.friendCode }],
    ['вигнати', '/api/clans/kick', { memberId: invitee.profile.id }],
    ['схвалити заявку', '/api/clans/request/approve', { requestId: 'whatever' }],
    ['змінити налаштування', '/api/clans/settings', { openJoin: true }],
    ['передати клан', '/api/clans/transfer', { memberId: invitee.profile.id }],
    ['поставити аватарку', '/api/clans/avatar', { dataUrl: dataUrl(makePng(8, 8)) }],
  ];
  for (const [what, path, body] of forbidden) {
    const asMember = await plain.post(path, body);
    ok(`рядовий не може ${what}`, asMember.status >= 400 && asMember.status < 500 && !asMember.body.ok,
      `${asMember.status} ${asMember.body.error || ''}`);
  }
  for (const [what, path, body] of forbidden) {
    const asAlien = await outsider.post(path, body);
    ok(`сторонній не може ${what}`, asAlien.status >= 400 && asAlien.status < 500 && !asAlien.body.ok,
      `${asAlien.status} ${asAlien.body.error || ''}`);
  }
  const alienSays = await outsider.post('/api/clans/invite', { code: bait.friendCode });
  ok('сторонньому кажуть, що він не у клані', /не у клані/i.test(alienSays.body.error || ''),
    alienSays.body.error);
  const memberSays = await plain.post('/api/clans/invite', { code: bait.friendCode });
  ok('рядовому кажуть про брак прав', /права лідера або офіцера/i.test(memberSays.body.error || ''),
    memberSays.body.error);
  const settingsSays = await plain.post('/api/clans/settings', { openJoin: true });
  ok('налаштування лишаються привілеєм лідера', /лише лідер/i.test(settingsSays.body.error || ''),
    settingsSays.body.error);
  ok('відмова нічого не змінила',
    (await leader.get('/api/clans/mine')).body.clan.openJoin === false);

  // ═══════════════════════════════════════════════════════════════
  section('Видимість: три різні обсяги даних');

  const HIDDEN_FROM_OUTSIDER = ['members', 'invites', 'requests', 'leaderId', 'standing',
    'openJoin', 'membership', 'leader', 'createdAt', 'canManage', 'isLeader'];
  const HIDDEN_FROM_MEMBER = ['members', 'invites', 'requests', 'leaderId'];
  const SHOWN_TO_ALL = ['id', 'tag', 'name', 'avatar', 'color', 'rating', 'memberCount', 'eventsWon'];

  // Стороннє подання приходить у двох місцях, де його ні з чим не сплутати:
  // у власній заявці прохача й у запрошенні запрошеного.
  const outsiderView = (await knocker.get('/api/clans/mine')).body.outgoing[0].clan;
  for (const f of SHOWN_TO_ALL) {
    ok(`сторонній бачить ${f}`, outsiderView[f] !== undefined);
  }
  for (const f of HIDDEN_FROM_OUTSIDER) {
    ok(`сторонньому не віддається ${f}`, outsiderView[f] === undefined,
      outsiderView[f] === undefined ? '' : JSON.stringify(outsiderView[f]).slice(0, 60));
  }
  ok('сторонній не має ролі в клані', outsiderView.viewerRole === null);
  ok('стороннє подання не містить жодного id учасника',
    !JSON.stringify(outsiderView).includes(openLeader.profile.id));

  const memberView = (await plain.get('/api/clans/mine')).body.clan;
  ok('учасник бачить місце клану в таблиці', typeof memberView.standing?.rank === 'number',
    `${memberView.standing?.rank} з ${memberView.standing?.totalClans}`);
  ok('учасник бачить власне членство', memberView.membership?.role === 'member'
    && typeof memberView.membership?.joinedAt === 'number');
  ok('учасник бачить налаштування вступу', memberView.openJoin === false);
  ok('учасник знає лідера', memberView.leader?.id === leader.profile.id);
  ok('учасник не має прав керування', memberView.canManage === false && memberView.isLeader === false);
  for (const f of HIDDEN_FROM_MEMBER) {
    ok(`рядовому не віддається ${f}`, memberView[f] === undefined,
      memberView[f] === undefined ? '' : JSON.stringify(memberView[f]).slice(0, 60));
  }
  ok('рядовий не бачить id інших учасників',
    !JSON.stringify(memberView).includes(invitee.profile.id), 'скан усього подання');
  ok('рядовий не бачить чужих дат вступу й рейтингів',
    !/"joinedAt":\s*\d+[^}]*"rating"/.test(JSON.stringify(memberView.members || null)));

  const managerView = (await leader.get('/api/clans/mine')).body.clan;
  ok('керівництво бачить склад', Array.isArray(managerView.members)
    && managerView.members.length === memberView.memberCount, `${managerView.members?.length} у складі`);
  ok('у складі є ролі, рейтинги й дати вступу', managerView.members.every(
    (m) => m.role && typeof m.rating === 'number' && typeof m.joinedAt === 'number'));
  ok('керівництво бачить обидві черги', Array.isArray(managerView.invites)
    && Array.isArray(managerView.requests));
  ok('керівництво має ознаку прав', managerView.canManage === true && managerView.isLeader === true);

  // Список кланів — публічний рейтинг, тобто завжди стороннє подання,
  // навіть для власного клану.
  const listed = (await leader.get('/api/clans')).body.clans || [];
  ok('таблиця кланів віддається', listed.length > 0, `${listed.length} кланів`);
  ok('у таблиці немає складів і черг',
    listed.every((c) => c.members === undefined && c.invites === undefined && c.requests === undefined));
  ok('у таблиці немає ролей глядача', listed.every((c) => c.viewerRole === null));

  // ═══════════════════════════════════════════════════════════════
  section('Модерація складу');

  const officerPromo = await leader.post('/api/clans/role', { memberId: plain.profile.id, role: 'officer' });
  ok('лідер підвищує до офіцера', officerPromo.body.ok, officerPromo.body.error || '');
  const officerView = (await plain.get('/api/clans/mine')).body.clan;
  ok('офіцер отримує доступ до складу', Array.isArray(officerView.members));
  ok('офіцер бачить черги', Array.isArray(officerView.invites) && Array.isArray(officerView.requests));
  const officerInvite = await plain.post('/api/clans/invite', { code: bait.friendCode });
  ok('офіцер може запрошувати', officerInvite.body.ok, officerInvite.body.error || '');
  const officerSettings = await plain.post('/api/clans/settings', { openJoin: true });
  ok('офіцер не змінює налаштування клану', officerSettings.status === 400
    && /лише лідер/i.test(officerSettings.body.error || ''), officerSettings.body.error);
  const officerAvatar = await plain.post('/api/clans/avatar', { dataUrl: dataUrl(makePng(8, 8)) });
  ok('офіцер не змінює аватарку', officerAvatar.status === 400
    && /лише лідер/i.test(officerAvatar.body.error || ''), officerAvatar.body.error);

  const selfKick = await leader.post('/api/clans/kick', { memberId: leader.profile.id });
  ok('себе виганяти не дають', selfKick.status === 400, selfKick.body.error);
  const kicked = await leader.post('/api/clans/kick', { memberId: invitee.profile.id });
  ok('лідер виганяє учасника', kicked.body.ok, kicked.body.error || '');
  ok('вигнаний лишається без клану', (await invitee.get('/api/clans/mine')).body.clan === null);

  const rejectMe = await player('rejectme', 'Відмовлений');
  await rejectMe.post('/api/clans/join', { tag: TAG });
  const rejectId = (await leader.get('/api/clans/mine')).body.clan.requests
    .find((r) => r.profileId === rejectMe.profile.id).id;
  const rejected = await leader.post('/api/clans/request/reject', { requestId: rejectId });
  ok('лідер відхиляє заявку', rejected.body.ok, rejected.body.error || '');
  ok('відхилений не потрапив у клан', (await rejectMe.get('/api/clans/mine')).body.clan === null);
  ok('відхилена заявка зникає з черги прохача',
    ((await rejectMe.get('/api/clans/mine')).body.outgoing || []).length === 0);

  const cancelMe = await player('cancelme', 'Передумав');
  const myReq = await cancelMe.post('/api/clans/join', { tag: TAG });
  const alienCancel = await outsider.post('/api/clans/request/cancel', { requestId: myReq.body.request.id });
  ok('чужу заявку не скасувати', alienCancel.status === 400, alienCancel.body.error);
  const cancelled = await cancelMe.post('/api/clans/request/cancel', { requestId: myReq.body.request.id });
  ok('гравець забирає власну заявку', cancelled.body.ok, cancelled.body.error || '');
  ok('заявки більше немає в черзі клану',
    !(await leader.get('/api/clans/mine')).body.clan.requests.some((r) => r.id === myReq.body.request.id));

  // Передавання перевіряємо на окремому клані, щоб не позбавити
  // основного лідера прав посеред тестів.
  const heirTag = freshTag();
  const oldBoss = await player('oldboss', 'Колишній');
  await oldBoss.post('/api/clans', { name: 'Спадок', tag: heirTag, openJoin: true });
  const heir = await player('heir', 'Спадкоємець');
  await heir.post('/api/clans/join', { tag: heirTag });
  const transferred = await oldBoss.post('/api/clans/transfer', { memberId: heir.profile.id });
  ok('лідер передає клан', transferred.body.ok, transferred.body.error || '');
  ok('спадкоємець став лідером', (await heir.get('/api/clans/mine')).body.clan?.isLeader === true);
  ok('колишній лідер лишився офіцером',
    (await oldBoss.get('/api/clans/mine')).body.clan?.viewerRole === 'officer');

  // ═══════════════════════════════════════════════════════════════
  section('Протерміновані записи в чергах (модулі, окрема база)');

  const ipLead = await authModule.register({
    email: 'exp.lead@example.com', password: PASSWORD, name: 'Термін', ip: '127.0.2.1',
  });
  const ipGuest = await authModule.register({
    email: 'exp.guest@example.com', password: PASSWORD, name: 'Спізнілий', ip: '127.0.2.2',
  });
  rankingsModule.ensureRatingFields(ipLead.profile);
  rankingsModule.ensureRatingFields(ipGuest.profile);
  clansModule.createClan(ipLead.profile.id, { name: 'Протерміновані', tag: 'EXPD' });
  const madeInvite = clansModule.inviteByFriendCode(ipLead.profile.id, ipGuest.profile.friendCode);
  ok('запрошення створене', !!madeInvite.invite?.id, madeInvite.error || '');

  const expClan = clansModule.getById(ipLead.profile.clanId);
  expClan.invites[0].expiresAt = Date.now() - 1000;   // відмотуємо годинник
  ok('протерміноване запрошення не показується власнику',
    clansModule.listInvitesForProfile(ipGuest.profile.id).length === 0);
  const lateAccept = clansModule.acceptInvite(ipGuest.profile.id, madeInvite.invite.id);
  ok('протерміноване запрошення не приймається',
    /Термін запрошення минув/.test(lateAccept.error || ''), lateAccept.error);
  ok('прострочене не лишає гравця в клані', !ipGuest.profile.clanId);
  ok('подання керівництва підчищає прострочене',
    (clansModule.publicClan(expClan, { viewerId: ipLead.profile.id }).invites || []).length === 0);

  const ipKnock = await authModule.register({
    email: 'exp.knock@example.com', password: PASSWORD, name: 'Стук', ip: '127.0.2.3',
  });
  rankingsModule.ensureRatingFields(ipKnock.profile);
  const madeReq = clansModule.requestJoin(ipKnock.profile.id, 'EXPD');
  ok('заявка створена', madeReq.pending === true, madeReq.error || '');
  expClan.requests[0].expiresAt = Date.now() - 1000;
  const lateApprove = clansModule.approveRequest(ipLead.profile.id, madeReq.request.id);
  ok('протермінована заявка не схвалюється',
    /Термін заявки минув/.test(lateApprove.error || ''), lateApprove.error);

  // ═══════════════════════════════════════════════════════════════
  section('Аватарка клану');

  const avatarPng = makePng(24, 24);
  const setAvatar = await leader.post('/api/clans/avatar', { dataUrl: dataUrl(avatarPng) });
  ok('лідер ставить аватарку', setAvatar.body.ok, setAvatar.body.error || '');
  const avatar = setAvatar.body.avatar;
  ok('аватарка позначена як завантажена', avatar?.uploaded === true);
  ok('URL веде у теку кланових аватарок', /^\/uploads\/clans\/[a-f0-9-]+-[a-f0-9]{8}\.png$/.test(avatar?.url || ''),
    avatar?.url);
  ok('версія — це відбиток вмісту', /^[a-f0-9]{8}$/.test(avatar?.version || ''), avatar?.version);

  const served = await fetch(BASE + avatar.url);
  const servedBytes = Buffer.from(await served.arrayBuffer());
  ok('картинка віддається за своїм URL', served.status === 200, `${servedBytes.length} Б`);
  ok('віддаються рівно ті самі байти', servedBytes.equals(avatarPng));
  ok('тип відповіді — PNG', /image\/png/.test(served.headers.get('content-type') || ''),
    served.headers.get('content-type'));

  // Стороннє подання беремо через власну заявку спостерігача, а не через
  // таблицю кланів: таблиця обрізана до 50 рядків і з часом наш клан із
  // нульовим рейтингом із неї випаде.
  const watcher = await player('watcher', 'Спостерігач');
  await watcher.post('/api/clans/join', { tag: TAG });
  const watcherView = (await watcher.get('/api/clans/mine')).body.outgoing[0].clan;
  ok('аватарка видима стороннім', watcherView?.avatar?.url === avatar.url, watcherView?.avatar?.url);
  ok('аватарка не тягне за собою склад клану', watcherView.members === undefined
    && watcherView.invites === undefined);

  section('Аватарку не обдурити заявленим типом');
  const textAsPng = Buffer.from('Це звичайний текст, а не картинка взагалі.', 'utf8');
  const fakePng = await leader.post('/api/clans/avatar', { dataUrl: dataUrl(textAsPng) });
  ok('текстовий файл під виглядом PNG відхиляється', fakePng.status === 400
    && /лише PNG, JPEG і WebP/i.test(fakePng.body.error || ''), fakePng.body.error);

  const magicOnly = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0x41),
  ]);
  const brokenHeader = await leader.post('/api/clans/avatar', { dataUrl: dataUrl(magicOnly) });
  ok('самої сигнатури без заголовка замало', brokenHeader.status === 400
    && /не вдалося прочитати/i.test(brokenHeader.body.error || ''), brokenHeader.body.error);

  const tiny = await leader.post('/api/clans/avatar', { dataUrl: dataUrl(Buffer.from('PNG', 'utf8')) });
  ok('обрізок коротший за сигнатуру відхиляється', tiny.status === 400, tiny.body.error);

  const huge = await leader.post('/api/clans/avatar', {
    dataUrl: dataUrl(makePng(600, 600, { solid: true })),
  });
  ok('картинка більша за 512×512 відхиляється', huge.status === 400
    && /512/.test(huge.body.error || ''), huge.body.error);

  const empty = await leader.post('/api/clans/avatar', { dataUrl: '' });
  ok('порожній вміст відхиляється', empty.status === 400, empty.body.error);

  // Понад MAX_BYTES по HTTP не пролазить фізично: 192 КБ у base64 — це
  // ~262 КБ тіла, тобто вже за лімітом express.json (256 КБ). Тому по
  // мережі перевіряємо, що завелике тіло не проходить і нічого не міняє,
  // а сам поріг байтів — прямим викликом валідатора.
  const oversizeBody = await leader.post('/api/clans/avatar', {
    dataUrl: `data:image/png;base64,${'A'.repeat(Math.round(uploads.MAX_BYTES * 1.45))}`,
  });
  ok('завелике тіло запиту не проходить', oversizeBody.status >= 400 && oversizeBody.status < 500,
    `${oversizeBody.status}`);
  const bigPng = makePng(300, 300, { noise: true });
  ok('заготовлений PNG справді більший за ліміт', bigPng.length > uploads.MAX_BYTES,
    `${Math.round(bigPng.length / 1024)} КБ проти ${uploads.MAX_BYTES / 1024} КБ`);
  ok('валідатор відкидає байти понад MAX_BYTES',
    /завелик/i.test(uploads.validateImage(bigPng).error || ''),
    uploads.validateImage(bigPng).error);
  ok('валідатор відкидає задовгий base64 ще до декодування',
    /завелик/i.test(uploads.validateImage('A'.repeat(uploads.MAX_BYTES * 2)).error || ''));

  const stillThere = (await leader.get('/api/clans/mine')).body.clan.avatar;
  ok('жодна невдала спроба не зіпсувала наявну аватарку', stillThere.url === avatar.url);

  section('Вихід за теку аватарок заблокований');
  const traversals = [
    '/uploads/clans/../../db.json',
    '/uploads/clans/..%2f..%2fdb.json',
    '/uploads/clans/%2e%2e%2f%2e%2e%2fdb.json',
    '/uploads/clans/%2e%2e/%2e%2e/db.json',
    '/uploads/clans/....//....//db.json',
    '/uploads/clans/%252e%252e%252f%252e%252e%252fdb.json',
    '/uploads/clans/..\\..\\db.json',
    '/uploads/clans/../../../server.js',
  ];
  for (const path of traversals) {
    const res = await rawGet(path);
    const leaked = /"emailIndex"|"passwordHash"|"tokenIndex"|require\(/.test(res.body);
    ok(`не віддає базу за ${path}`, res.status >= 400 && !leaked,
      `${res.status}${leaked ? ' — ВИТІК!' : ''}`);
  }
  const dirIndex = await rawGet('/uploads/clans/');
  ok('теку аватарок не можна перелічити', dirIndex.status >= 400
    && !dirIndex.body.includes('.png'), `${dirIndex.status}`);
  for (const path of ['/db.json', '/data/db.json', '/uploads/db.json']) {
    const res = await rawGet(path);
    ok(`база не лежить на ${path}`, res.status >= 400
      && !/"emailIndex"/.test(res.body), `${res.status}`);
  }

  section('Зняття аватарки');
  const removed = await leader.post('/api/clans/avatar/remove');
  ok('лідер знімає аватарку', removed.body.ok, removed.body.error || '');
  ok('подання повертає заглушку', removed.body.avatar?.uploaded === false
    && removed.body.avatar?.url === null);
  ok('заглушка детермінована від тегу', removed.body.avatar?.initials === TAG.slice(0, 2)
    && /^hsl\(/.test(removed.body.avatar?.accent || ''), removed.body.avatar?.accent);
  const gone = await fetch(BASE + avatar.url);
  ok('файл більше не віддається', gone.status === 404, `${gone.status}`);
  const removeTwice = await leader.post('/api/clans/avatar/remove');
  ok('знімати нічого вдруге не можна', removeTwice.status === 400, removeTwice.body.error);

  // ═══════════════════════════════════════════════════════════════
  section('Офлайн-матч із ботом: чесний запис');

  const win = honestWin('win');
  ok('локальний реплей підтверджує чесність запису', win.verdict.ok, win.verdict.error || '');
  ok('у записі немає рахунку — лише сід і ходи',
    !('score' in win.record) && !('scores' in win.record) && !('rp' in win.record));

  const gamer = await player('gamer', 'Гравець');
  const before = (await gamer.get('/api/me')).body.profile.lifetimeRp;
  const submitted = await gamer.post('/api/pvp/bot/result', win.record);
  ok('чесний матч зараховується', submitted.body.accepted === true, submitted.body.error || '');
  ok('це не позначено дублікатом', submitted.body.duplicate === false);
  ok('сервер повертає свій рахунок', submitted.body.score === win.verdict.score,
    `${submitted.body.score} проти ${win.verdict.score}`);
  ok('рахунок суперника теж рахує сервер',
    submitted.body.opponentScore === win.verdict.opponentScore);
  ok('перемога визнана', submitted.body.won === true && submitted.body.draw === false);
  ok('нараховані очки', submitted.body.rp > 0, `${submitted.body.rp} RP`);

  const expectedWin = Math.max(1, Math.round(rating.rpForPvpPlacement(1, 2) * rating.BOT_MATCH_FACTOR));
  ok('перемога над ботом коштує 65% від людської', submitted.body.rp === expectedWin,
    `${submitted.body.rp} = round(${rating.rpForPvpPlacement(1, 2)} × ${rating.BOT_MATCH_FACTOR})`);
  ok('коефіцієнт повідомляється клієнту', submitted.body.coefficient === rating.BOT_MATCH_FACTOR);
  ok('очки справді додались профілю',
    submitted.body.profile.lifetimeRp - before === submitted.body.rp,
    `${before} → ${submitted.body.profile.lifetimeRp}`);

  const dup = await gamer.post('/api/pvp/bot/result', win.record);
  ok('повтор того самого ключа не нараховує вдруге', dup.body.duplicate === true, dup.body.error || '');
  ok('повтор віддає той самий рахунок і очки',
    dup.body.score === submitted.body.score && dup.body.rp === submitted.body.rp);
  ok('рейтинг після повтору не зріс',
    (await gamer.get('/api/me')).body.profile.lifetimeRp === submitted.body.profile.lifetimeRp);

  const thief = await player('thief', 'Крадій');
  const stolenKey = clone(honestWin('steal').record);
  stolenKey.idempotencyKey = win.record.idempotencyKey;
  const theft = await thief.post('/api/pvp/bot/result', stolenKey);
  ok('чужий ключ матчу відхиляється', theft.status === 409, `${theft.status} ${theft.body.error || ''}`);
  ok('крадій не отримав очок', (await thief.get('/api/me')).body.profile.lifetimeRp === 0);

  const loser = await player('loser', 'Переможений');
  const loss = honestLoss('loss');
  const lost = await loser.post('/api/pvp/bot/result', loss.record);
  const expectedLoss = Math.max(1, Math.round(rating.rpForPvpPlacement(2, 2) * rating.BOT_MATCH_FACTOR));
  ok('поразка теж зараховується', lost.body.accepted === true, lost.body.error || '');
  ok('за поразку теж 65% від людської ціни', lost.body.rp === expectedLoss,
    `${lost.body.rp} = round(${rating.rpForPvpPlacement(2, 2)} × ${rating.BOT_MATCH_FACTOR})`);
  ok('перемога дорожча за поразку', expectedWin > expectedLoss, `${expectedWin} > ${expectedLoss}`);

  const forgedScore = clone(honestWin('forged').record);
  const honestVerdict = botMatch.replay(forgedScore);
  forgedScore.score = 999999;
  forgedScore.scores = [999999, 0];
  forgedScore.rp = 500;
  forgedScore.won = true;
  const scorer = await player('scorer', 'Приписувач');
  const scored = await scorer.post('/api/pvp/bot/result', forgedScore);
  ok('дописаний у запис рахунок ігнорується', scored.body.score === honestVerdict.score,
    `${scored.body.score} замість ${forgedScore.score}`);
  ok('дописані очки теж ігноруються', scored.body.rp === expectedWin, `${scored.body.rp}`);

  section('Офлайн-матч із ботом: підробки');

  const tamperer = await player('tamper', 'Шахрай');
  const src = playHonestMatch(`tamper-${RUN}`, 6, freshKey('src'));
  ok('вихідний матч для підробок чесний', botMatch.replay(src.record).ok);

  // Хід людини беремо пізній: на першому ході поле порожнє, тобто немає
  // зайнятої клітинки, на яку можна незаконно накластися.
  const humanTurn = src.record.moves.reduce(
    (best, m, i) => (m.slot === 0 && m.type !== 'skip' && src.occupied[i] ? i : best), -1);
  const botTurn = src.record.moves.findIndex((m) => m.slot === 1 && m.type !== 'skip');
  const spot = humanTurn >= 0 ? src.occupied[humanTurn] : null;
  ok('знайдено зайняту клітинку для нелегального ходу', !!spot && botTurn >= 0,
    spot ? `хід ${humanTurn}, клітинка ${spot.r}:${spot.c}` : '');

  const tampers = [];
  {
    const r = clone(src.record);
    r.moves[humanTurn].dice = [6, 6];
    tampers.push(['підмінені кубики', r, /кубики не збігаються/i]);
  }
  {
    const r = clone(src.record);
    r.moves[humanTurn].r = spot.r;
    r.moves[humanTurn].c = spot.c;
    tampers.push(['накладання на зайняте поле', r, /недопустиме розміщення/i]);
  }
  {
    const r = clone(src.record);
    const m = r.moves[humanTurn];
    m.w = m.dice[0] + m.dice[1] + 1;
    tampers.push(['прямокутник не за кубиками', r, /розміри не відповідають кубикам/i]);
  }
  {
    const r = clone(src.record);
    r.moves[botTurn].c = r.moves[botTurn].c === 0 ? 1 : r.moves[botTurn].c - 1;
    tampers.push(['підроблений хід бота', r, /хід бота підроблено/i]);
  }
  {
    // Небезпечний пропуск — саме за БОТА: змусивши його стояти, клієнт
    // лишає собі більше поля. Добровільний пропуск ЛЮДИНИ, навпаки,
    // законний (онлайн він дозволений так само) і перевіряється окремо
    // нижче — там він має бути ПРИЙНЯТИЙ.
    const r = clone(src.record);
    const src0 = src.record.moves[botTurn];
    r.moves[botTurn] = { n: src0.n, slot: src0.slot, type: 'skip', dice: src0.dice };
    tampers.push(['пропуск за бота', r, /бот не мав права пропускати/i]);
  }
  {
    const r = clone(src.record);
    r.moves.push({ n: 99, slot: 0, dice: [1, 1], r: 0, c: 0, w: 1, h: 1 });
    tampers.push(['зайві ходи в кінці', r, /зайві ходи/i]);
  }
  {
    const r = clone(src.record);
    r.side = src.record.side + 2;
    tampers.push(['підмінений розмір поля', r, /розмір поля не збігається/i]);
  }
  {
    const r = clone(src.record);
    // Підміна підписів — спосіб привласнити кращий бік: обидві сторони
    // можна розіграти ходами бота й назвати «людиною» ту, якій випали
    // кращі кубики. Місця закріплені саме тому.
    r.players = [{ kind: 'bot' }, { kind: 'human' }];
    tampers.push(['переставлені сторони', r, /перший за столом/i]);
  }
  {
    const r = clone(src.record);
    r.moves[humanTurn].slot = 1;
    tampers.push(['хід приписано не тому гравцю', r, /не тому гравцю/i]);
  }
  {
    const r = clone(src.record);
    r.rounds = src.record.rounds + 1;
    tampers.push(['дописаний раунд', r, /відсутній|розмір поля/i]);
  }
  {
    const r = clone(src.record);
    r.moves.splice(humanTurn, 1);
    tampers.push(['викинутий хід', r, /порушено порядок|бота підроблено|кубики/i]);
  }
  {
    const r = clone(src.record);
    r.players = [{ kind: 'human' }, { kind: 'human' }];
    tampers.push(['матч без бота', r, /перший за столом|гравця й бота/i]);
  }

  for (const [label, record, re] of tampers) {
    record.idempotencyKey = freshKey('t');
    const local = botMatch.replay(record);
    const res = await tamperer.post('/api/pvp/bot/result', record);
    ok(`${label} — відхилено`, res.status === 400 && !res.body.accepted && re.test(res.body.error || ''),
      res.body.error || `status ${res.status}`);
    ok(`${label} — і реплей модуля згоден`, !local.ok, local.error || 'реплей прийняв підробку!');
  }
  ok('жодна підробка не дала очок', (await tamperer.get('/api/me')).body.profile.lifetimeRp === 0);

  // Зворотний бік тієї ж межі: онлайн кнопка «Пропустити» доступна завжди
  // (rooms.js, 'skip_turn'), тож офлайн вона не має знищувати матч. Раніше
  // один добровільний пропуск відхиляв увесь запис — гравець втрачав усі
  // очки за партію й не розумів чому.
  {
    const skipper = client();
    await skipper.post('/api/auth/register', {
      email: `skipper.${RUN}@example.com`, password: 'Zahyst7Kvitka',
    });
    // Той самий сід із пропуском і без нього: рахунки з різних сідів
    // між собою незіставні, бо там інші кубики й інше поле.
    const seed = `skipseed-${RUN}`;
    const baseBuilt = playHonestMatch(seed, 6, freshKey('nosk'));
    const base = { ...botMatch.replay(baseBuilt.record), record: baseBuilt.record };
    const built = playHonestMatch(seed, 6, freshKey('sk'), { humanSkipsTurn: 0 });
    const rec = built.record;
    rec.idempotencyKey = freshKey('skip');

    const local = botMatch.replay(rec);
    ok('добровільний пропуск людини — реплей приймає', local.ok, local.error || '');
    const res = await skipper.post('/api/pvp/bot/result', rec);
    ok('добровільний пропуск людини — сервер зараховує',
      res.status === 200 && res.body.accepted === true, res.body.error || `status ${res.status}`);
    // Свідомо НЕ перевіряємо, що рахунок упав: пропуск міняє все поле,
    // тож наступні ходи можуть лягти вдаліше й перекрити втрату. Важливо
    // інше — матч лишається дійсним, а не згорає цілком.
    ok('пропущений хід не потрапив у залік',
      local.ok && rec.moves.filter((m) => m.slot === 0 && m.type !== 'skip').length
        < base.record.moves.filter((m) => m.slot === 0 && m.type !== 'skip').length,
      local.ok ? `${local.score} балів проти ${base.score}` : '');
  }

  const stale = clone(honestWin('stale').record);
  stale.finishedAt = Date.now() - botMatch.MAX_AGE_MS - 60000;
  const staleRes = await tamperer.post('/api/pvp/bot/result', stale);
  ok('матч, старший за MAX_AGE_MS, не зараховується', staleRes.status === 400
    && /застарий/i.test(staleRes.body.error || ''), staleRes.body.error);

  const future = clone(honestWin('future').record);
  future.finishedAt = Date.now() + 3 * 86400000;
  const futureRes = await tamperer.post('/api/pvp/bot/result', future);
  ok('матч із майбутнього не зараховується', futureRes.status === 400
    && /майбутньому/i.test(futureRes.body.error || ''), futureRes.body.error);

  const badKey = clone(honestWin('badkey').record);
  badKey.idempotencyKey = 'ой';
  const badKeyRes = await tamperer.post('/api/pvp/bot/result', badKey);
  ok('короткий ключ ідемпотентності відхиляється', badKeyRes.status === 400
    && /ключ ідемпотентності/i.test(badKeyRes.body.error || ''), badKeyRes.body.error);

  const guestTry = await client().post('/api/pvp/bot/result', clone(honestWin('guest').record));
  ok('гість не може зарахувати матч із ботом', guestTry.status === 401
    && guestTry.body.code === 'account_required', `${guestTry.status}`);

  section('Бот не обходить денну стелю PvP');
  const farmer = await player('farmer', 'Фармер');
  const awards = [];
  for (let i = 0; i < 20; i++) {
    const match = honestWin(`farm${i}`);
    const res = await farmer.post('/api/pvp/bot/result', match.record);
    if (!res.body.accepted) { awards.push(NaN); break; }
    awards.push(res.body.rp);
    if (res.body.rp === 0) break;   // стелю досягнуто, далі буде те саме
  }
  const total = awards.reduce((s, v) => s + v, 0);
  ok('усі матчі зараховані як матчі', awards.every((v) => Number.isFinite(v)), `${awards.length} матчів`);
  ok('сума очок упирається в стелю', total === rating.PVP_DAILY_CAP,
    `${total} з ${rating.PVP_DAILY_CAP}: ${awards.join('+')}`);
  ok('останній матч перед стелею урізано, а не відкинуто',
    awards.filter((v) => v > 0 && v < expectedWin).length <= 1);
  ok('після стелі матчі приймаються, але без очок',
    awards[awards.length - 1] === 0, `останній дав ${awards[awards.length - 1]} RP`);

  // ═══════════════════════════════════════════════════════════════
  section('Pixel Art Battle: полотно росте від складу');

  const soloBoss = await player('solo', 'Одинак');
  await soloBoss.post('/api/clans', { name: 'Одинаки', tag: freshTag() });
  const soloRoll = await soloBoss.post('/api/battle/roll', { eventId: null });
  ok('кидок без події відхиляється', soloRoll.status === 400, soloRoll.body.error);

  const weekly = (await soloBoss.get('/api/battle?period=weekly')).body.event;
  await soloBoss.post('/api/battle/roll', { eventId: weekly.id });
  const soloBoard = (await soloBoss.get('/api/battle?period=weekly')).body.event.myBoard;

  const bigTag = freshTag();
  const chief = await player('chief', 'Отаман');
  await chief.post('/api/clans', { name: 'Велика родина', tag: bigTag, openJoin: true });
  for (let i = 0; i < 7; i++) {
    const m = await player(`grunt${i}`, `Боєць ${i + 1}`);
    const joined = await m.post('/api/clans/join', { tag: bigTag });
    if (!joined.body.joined) throw new Error(`боєць ${i} не вступив: ${joined.body.error}`);
  }
  await chief.post('/api/battle/roll', { eventId: weekly.id });
  const bigBoard = (await chief.get('/api/battle?period=weekly')).body.event.myBoard;

  ok('склад зафіксовано на старті участі',
    soloBoard.rosterAtStart === 1 && bigBoard.rosterAtStart === 8,
    `${soloBoard.rosterAtStart} проти ${bigBoard.rosterAtStart}`);
  ok('великий клан отримує більше полотно', bigBoard.size > soloBoard.size,
    `${soloBoard.size} проти ${bigBoard.size}`);
  ok('розмір рахується формулою бюджету, а не навмання',
    soloBoard.size === battleModule.computeBoardSize('weekly', 1)
    && bigBoard.size === battleModule.computeBoardSize('weekly', 8),
    `${battleModule.computeBoardSize('weekly', 1)} / ${battleModule.computeBoardSize('weekly', 8)}`);
  ok('полотно збігається з роздільністю цілі',
    bigBoard.canvas.length === bigBoard.size * bigBoard.size);

  section('Друга фігура під замком до 70% точності');
  const monthlyId = (await chief.get('/api/battle?period=monthly')).body.event.id;
  await chief.post('/api/battle/roll', { eventId: monthlyId });
  const bonus = (await chief.get(`/api/battle/bonus?eventId=${monthlyId}`)).body.bonus;
  ok('стан другої фігури повідомляється', !!bonus, 'GET /api/battle/bonus');
  ok('поріг відкриття — 70%', bonus.threshold === 0.7, `${bonus.threshold}`);
  ok('на порожньому полотні друга фігура закрита', bonus.unlocked === false
    && bonus.accuracy < bonus.threshold, `точність ${bonus.accuracy}`);
  ok('нічого ще не обрано', bonus.chosen === null && bonus.stage2 === null);
  ok('варіанти показані наперед', Array.isArray(bonus.options) && bonus.options.length === 3,
    `${bonus.options?.length} варіантів`);

  const choose = await chief.post('/api/battle/bonus/choose', {
    eventId: monthlyId, artKey: bonus.options[0].artKey,
  });
  ok('вибір під замком відхиляється', choose.status === 400 && choose.body.code === 'locked',
    `${choose.status} ${choose.body.error || ''}`);
  ok('відмова пояснює поріг', /70%/.test(choose.body.error || ''), choose.body.error);

  const paintStage2 = await chief.post('/api/battle/paint', {
    eventId: monthlyId, r: 0, c: 0, rot: false, color: 0, stage: 2,
  });
  ok('малювати по закритій другій фігурі не можна', paintStage2.status === 400
    && paintStage2.body.code === 'stage2_locked', paintStage2.body.error);

  const alienChoose = await outsider.post('/api/battle/bonus/choose', {
    eventId: monthlyId, artKey: bonus.options[0].artKey,
  });
  ok('сторонній не обирає другу фігуру чужому клану', alienChoose.status >= 400,
    `${alienChoose.status} ${alienChoose.body.error || ''}`);

  // ═══════════════════════════════════════════════════════════════
  section('Ліміт кидків і прихована економіка');
  console.log('  … чекаємо на фоновий цикл кидків (перезарядка сервера)');
  const rolls = await rollsPromise;
  if (rolls.error) {
    ok('фоновий цикл кидків відпрацював', false, rolls.error);
  } else if (rolls.skipped) {
    console.log(`  ⏭  цикл пропущено: ${rolls.skipped}`);
  } else {
    ok('до першого кидка дошки клану ще немає', rolls.boardBeforeFirstRoll === null);
    ok('після кидка зʼявляється облік норми', !!rolls.afterFirst
      && typeof rolls.afterFirst.used === 'number');
    ok('норма збігається з оголошеною подією', rolls.afterFirst.limit === rolls.limitFromEvent,
      `${rolls.afterFirst.limit}`);
    ok('перший кидок списано', rolls.afterFirst.used === 1
      && rolls.afterFirst.left === rolls.afterFirst.limit - 1,
      `used=${rolls.afterFirst.used} left=${rolls.afterFirst.left}`);
    ok('невитрачений кидок не перекидається',
      JSON.stringify(rolls.repeat.dice) === JSON.stringify(rolls.first.dice)
      && rolls.repeat.pending === true,
      `${JSON.stringify(rolls.first.dice)} → ${JSON.stringify(rolls.repeat.dice)}`);
    ok('повторний виклик нічого не списує', rolls.repeat.rolls.used === 1,
      `used=${rolls.repeat.rolls.used}`);
    ok('виданий кидок переживає перезавантаження сторінки',
      JSON.stringify(rolls.pendingDice) === JSON.stringify(rolls.first.dice),
      JSON.stringify(rolls.pendingDice));
    ok('лічильник росте з кожним кидком', rolls.afterSecond.used === 2
      && rolls.afterSecond.left === rolls.afterSecond.limit - 2,
      `used=${rolls.afterSecond.used}`);
    ok('скидання призначене на найближчу північ UTC',
      rolls.afterFirst.resetsAt > Date.now()
      && rolls.afterFirst.resetsAt - Date.now() <= 86400000
      && new Date(rolls.afterFirst.resetsAt).toISOString().endsWith('T00:00:00.000Z'),
      new Date(rolls.afterFirst.resetsAt).toISOString());
    ok('вичерпана норма дає 429, а не 400', rolls.over.status === 429, `${rolls.over.status}`);
    ok('відповідь несе код roll_limit', rolls.over.body.code === 'roll_limit', rolls.over.body.code);
    ok('відповідь каже, коли норма оновиться', typeof rolls.over.body.resetsAt === 'number'
      && rolls.over.body.resetsAt > Date.now());
    ok('у відмові видно нульовий залишок', rolls.over.body.rolls?.left === 0
      && rolls.over.body.rolls?.used === rolls.over.body.rolls?.limit,
      `${rolls.over.body.rolls?.used}/${rolls.over.body.rolls?.limit}`);
    ok('дошка теж показує нуль', rolls.finalBoard.rolls.left === 0);

    const econ = rolls.economy;
    ok('економіка оголошена вимкненою', econ?.enabled === false && econ?.status === 'in_development',
      JSON.stringify(econ));
    ok('у прапорці економіки більше нічого немає', Object.keys(econ).length === 2,
      Object.keys(econ).join(', '));
    for (const leak of ['price', 'coins', 'wallet', 'balance', 'pack-5', 'pack-20', 'purchase']) {
      ok(`вітрина не витікає: ${leak}`, !new RegExp(leak, 'i').test(rolls.battleJson));
    }
  }

  for (const path of ['/api/battle/purchase', '/api/battle/rolls/buy', '/api/wallet', '/api/battle/wallet']) {
    const res = await leader.post(path, { eventId: 'x' });
    ok(`точки входу в покупки немає: ${path}`, res.status === 404, `${res.status}`);
  }

  console.log(`\n${'─'.repeat(56)}`);
  console.log(`\x1b[1mПідсумок нових можливостей:\x1b[0m ${pass} пройдено, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('\n❌', err);
  process.exit(1);
});
