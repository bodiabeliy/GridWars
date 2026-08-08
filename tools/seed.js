#!/usr/bin/env node
'use strict';
/**
 * НАПОВНЕННЯ БАЗИ ТЕСТОВИМИ ДАНИМИ.
 *
 * Навіщо: на порожній базі більшу частину гри неможливо перевірити
 * руками. Таблиця лідерів порожня, ліги в усіх Bronze, кланових
 * рейтингів немає, а рейтингові очки нараховуються лише при закритті
 * доби — тобто опівночі UTC. Тестувальник просто не побачить, що
 * система працює.
 *
 * Цей скрипт створює правдоподібний світ: гравців із різних країн,
 * клани різного розміру, десять уже підбитих діб і кланову подію в
 * розпалі. Після нього всі таблиці населені, а ліги — розподілені.
 *
 * ⚠️  ЗАПУСКАТИ ЛИШЕ З ЗУПИНЕНИМ СЕРВЕРОМ.
 *     Сервер тримає базу в пам'яті й перезапише файл при першому ж
 *     збереженні, стерши все, що ми тут записали.
 *
 *   node tools/seed.js            # створити світ
 *   node tools/seed.js --reset    # спершу стерти наявну базу
 */

const fs = require('fs');
const path = require('path');

// Той самий .env, що й у сервера: інакше наповнення пішло б у типову
// теку, а сервер читав би базу з тієї, що вказана у файлі.
require('../src/env').loadEnv();

const DATA_DIR = process.env.PLOSHA_DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

if (process.argv.includes('--reset')) {
  try {
    fs.unlinkSync(DB_FILE);
    console.log('База стерта.\n');
  } catch { /* її й не було */ }
}

/**
 * Попередження про запущений сервер — найчастіша причина «наповнив,
 * а нічого не змінилось»: сервер тримає базу в памʼяті й затирає файл
 * першим же збереженням.
 *
 * Перевірка крос-платформна: ss є в Linux, netstat — у Windows і macOS.
 */
function serverLooksRunning() {
  const { execSync } = require('child_process');
  const port = Number(process.env.PORT || 3000);
  const probes = process.platform === 'win32'
    ? [`netstat -ano -p TCP | findstr LISTENING | findstr :${port}`]
    : [`ss -lntH 'sport = :${port}' 2>/dev/null`, `netstat -an 2>/dev/null | grep LISTEN | grep "\\.${port} "`];
  for (const cmd of probes) {
    try {
      if (execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) return true;
    } catch { /* команди немає або нічого не знайдено */ }
  }
  return false;
}

if (serverLooksRunning()) {
  console.log(`⚠️  Порт ${process.env.PORT || 3000} зайнятий — схоже, сервер працює.`);
  console.log('   Зупини його (Ctrl+C), інакше він перезапише базу з памʼяті.\n');
}

const store = require('../src/store');
const profiles = require('../src/profiles');
const clans = require('../src/clans');
const rankings = require('../src/rankings');
const rating = require('../src/rating');
const daily = require('../src/daily');
const battle = require('../src/pixelBattle');
const auth = require('../src/auth');
const { utcDayKey } = require('../src/rng');

// Спільний пароль для всіх тестових акаунтів — щоб можна було зайти
// будь-ким і подивитись на гру його очима.
const PASSWORD = 'TestoveSlovo7';

const FIRST = ['Андрій', 'Оксана', 'Богдан', 'Марія', 'Дмитро', 'Софія', 'Ігор', 'Катерина',
  'Тарас', 'Леся', 'Роман', 'Наталя', 'Максим', 'Юлія', 'Олег', 'Ірина',
  'Василь', 'Ганна', 'Сергій', 'Вікторія', 'Павло', 'Дарина', 'Микола', 'Аліна',
  'Артем', 'Христина', 'Юрій', 'Олена', 'Володимир', 'Тетяна'];
const LAST = ['Коваль', 'Шевчук', 'Бондар', 'Ткаченко', 'Мельник', 'Кравець',
  'Поліщук', 'Марченко', 'Лисенко', 'Гончар'];
const COUNTRIES = ['UA', 'UA', 'UA', 'UA', 'PL', 'PL', 'DE', 'US', 'GB', 'CZ', 'CA', 'LT'];

const CLAN_DEFS = [
  { tag: 'FOX', name: 'Піксельні лиси', emoji: '🦊', color: '#fb923c', size: 12 },
  { tag: 'WOLF', name: 'Нічні вовки', emoji: '🐺', color: '#7c5cbf', size: 9 },
  { tag: 'HAWK', name: 'Соколи', emoji: '🦅', color: '#00c2a8', size: 6 },
  { tag: 'BEAR', name: 'Ведмежий кут', emoji: '🐻', color: '#e94560', size: 15 },
  { tag: 'STAR', name: 'Зорепад', emoji: '⭐', color: '#ffd700', size: 4 },
];

// Детермінований генератор — повторний запуск дає той самий світ,
// тож баг, який відтворився один раз, відтвориться і вдруге.
let rngState = 20260803;
function rnd() {
  rngState = (rngState * 1103515245 + 12345) & 0x7fffffff;
  return rngState / 0x7fffffff;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

async function main() {
  store.load();
  const db = store.get();
  const created = [];

  console.log('Створюємо гравців…');
  for (let i = 0; i < 60; i++) {
    const name = `${pick(FIRST)} ${pick(LAST)}`;
    const email = `player${i + 1}@test.local`;
    if (db.emailIndex[email]) continue;

    const res = await auth.register({
      email,
      password: PASSWORD,
      name,
      ip: `10.0.${(i >> 8) & 255}.${i & 255}`,
      ua: 'seed',
    });
    if (res.error) {
      console.log(`  ⚠️  ${email}: ${res.error}`);
      continue;
    }
    rankings.setCountry(res.profile.id, pick(COUNTRIES));
    created.push(res.profile);
  }
  console.log(`  ${created.length} гравців`);

  console.log('Створюємо клани…');
  let cursor = 0;
  const madeClans = [];
  for (const def of CLAN_DEFS) {
    const leader = created[cursor];
    if (!leader) break;
    const made = clans.createClan(leader.id, def);
    if (made.error) {
      console.log(`  ⚠️  [${def.tag}]: ${made.error}`);
      continue;
    }
    cursor++;
    for (let i = 1; i < def.size && cursor < created.length; i++, cursor++) {
      clans.joinClan(created[cursor].id, def.tag);
    }
    madeClans.push(made.clan);
    console.log(`  ${def.emoji} [${def.tag}] ${def.name} — ${made.clan.members.length} учасників`);
  }

  console.log('Заповнюємо десять минулих діб…');
  // Кожна доба закривається одразу — саме це нараховує RP за місцем
  // і робить ліги осмисленими. Без цього всі лишились би в Bronze.
  for (let back = 10; back >= 1; back--) {
    const dateKey = new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
    const puzzle = daily.getPuzzle(dateKey);
    if (!db.daily[dateKey]) db.daily[dateKey] = { entries: {} };

    // Грають не всі й не щодня — так виглядає справжня участь.
    const participants = created.filter(() => rnd() < 0.65);
    participants.forEach((p, idx) => {
      const skill = 0.45 + (idx % 7) * 0.08;          // у когось стабільно краще
      const coverage = Math.min(1, skill + rnd() * 0.25);
      const covered = Math.round(puzzle.targetCells * coverage);
      const score = Math.max(0, Math.round(covered * 100 + rnd() * 900 - 300));
      db.daily[dateKey].entries[p.id] = {
        profileId: p.id,
        name: p.name,
        clanId: profiles.getById(p.id).clanId || null,
        score,
        breakdown: {
          coverage: Math.round(coverage * 1000) / 1000,
          perfect: coverage >= 0.999,
          covered,
          targetCells: puzzle.targetCells,
        },
        moves: [],
        at: Date.now() - back * 86400000 + idx * 1000,
      };
      profiles.registerDailyPlay(p.id, score);
    });
    const result = rankings.closeDay(dateKey);
    console.log(`  ${dateKey}: ${result.fieldSize} гравців, топ ${result.table[0]?.score ?? 0} балів`);
  }

  console.log('Розводимо гравців по лігах…');
  // Трохи додаткових очок найактивнішим, щоб шкала ліг була заповнена
  // не лише знизу: інакше перевірити вигляд Diamond чи Legend ніяк.
  const boosted = [
    [0, 52000], [1, 30000], [2, 18000], [3, 10500], [4, 5200], [5, 2600], [6, 900],
  ];
  for (const [idx, rp] of boosted) {
    if (created[idx]) {
      rankings.awardRp(created[idx].id, rp, 'seed', { note: 'наповнення' });
    }
  }
  const promo = rankings.runWeeklyPromotion(`SEED-${Date.now().toString(36)}`);
  console.log(`  підвищено: ${promo.promotions}`);

  console.log('Малюємо в кланової події…');
  const event = battle.getCurrentEvent('weekly');
  const target = battle.getTarget(event.id, event.size);
  // Три клани з різною якістю роботи — щоб таблиця показувала різні
  // складові балу, а не однакові рядки.
  const quality = [
    { clan: madeClans[0], share: 0.92, accuracy: 0.97, active: 1.0 },
    { clan: madeClans[3], share: 0.85, accuracy: 0.88, active: 0.35 }, // великий, але млявий
    { clan: madeClans[4], share: 0.70, accuracy: 0.99, active: 1.0 },  // малий і точний
  ];
  for (const q of quality) {
    if (!q.clan) continue;
    const board = battle.getBoard(event, q.clan.id, { create: true });
    const members = clans.memberIds(q.clan.id);
    const workers = members.slice(0, Math.max(1, Math.round(members.length * q.active)));
    let t = 0;
    for (let i = 0; i < target.pixels.length; i++) {
      if (target.pixels[i] === -1) continue;
      if (rnd() > q.share) continue;
      const correct = rnd() < q.accuracy;
      const color = correct
        ? target.pixels[i]
        : (target.pixels[i] + 1) % target.palette.length;
      board.canvas[i] = color;
      const who = workers[Math.floor(rnd() * workers.length)];
      const stat = board.contributors[who] || { placements: 0, gain: 0, firstAt: Date.now(), lastAt: 0 };
      stat.placements += 1;
      stat.gain += correct ? 1 : 0;
      stat.lastAt = Date.now();
      board.contributors[who] = stat;
      board.placements += 1;
      if (board.log.length < 5000) {
        t += int(20000, 400000);
        board.log.push({ t, p: who, r: (i / event.size) | 0, c: i % event.size, w: 1, h: 1, ci: color });
      }
    }
    const m = battle.measure(board, target);
    console.log(`  ${q.clan.emoji} [${q.clan.tag}]: точність ${Math.round(m.accuracy * 100)}%, ` +
      `${Object.keys(board.contributors).length}/${members.length} активних`);
  }

  console.log('Додаємо друзів…');
  // Першому гравцеві — коло друзів, щоб вкладка «ТОП друзів» не була порожньою.
  const hero = created[0];
  for (let i = 1; i <= 8 && i < created.length; i++) {
    rankings.addFriend(hero.id, profiles.getById(created[i].id).friendCode);
  }

  store.saveSync();

  // ── Підсумок із того, що потрібно тестувальнику
  const heroProfile = profiles.getById(hero.id);
  const heroSummary = rankings.ratingSummary(hero.id);
  const dist = rankings.leagueDistribution().filter((l) => l.count > 0);

  console.log(`\n${'═'.repeat(58)}`);
  console.log('СВІТ ГОТОВИЙ\n');
  console.log(`Пароль до всіх тестових акаунтів:  ${PASSWORD}`);
  console.log(`Головний тестовий гравець:         player1@test.local`);
  console.log(`  імʼя:      ${heroProfile.name}`);
  console.log(`  ліга:      ${heroSummary.league.icon} ${heroSummary.league.name} · ${heroSummary.seasonRp} RP`);
  console.log(`  клан:      ${madeClans[0]?.emoji} [${madeClans[0]?.tag}]`);
  console.log(`  код друга: ${heroProfile.friendCode} · друзів ${heroProfile.friends.length}`);
  console.log(`\nІнші акаунти: player2@test.local … player${created.length}@test.local`);
  console.log(`\nРозподіл по лігах:`);
  dist.forEach((l) => console.log(`  ${l.icon} ${l.name.padEnd(13)} ${l.count}`));
  console.log(`\nКлани: ${madeClans.map((c) => `${c.emoji}[${c.tag}]`).join(' ')}`);
  console.log(`Підбито діб: 10 · сезон ${rating.seasonKey()}`);
  // Підказка залежить від того, чи вже налаштований .env: інакше
  // тестувальник запустить сервер і знову побачить вимкнену адмінку.
  const admins = String(process.env.PLOSHA_ADMIN_EMAILS || '');
  if (admins.includes('player1@test.local')) {
    console.log(`\nТепер запусти сервер:  npm start`);
  } else {
    console.log(`\nЩоб зайти в адмінку, додай у .env:`);
    console.log(`  PLOSHA_ADMIN_EMAILS=player1@test.local`);
    console.log(`і запусти сервер:  npm start`);
  }
  console.log(`${'═'.repeat(58)}`);
}

main().catch((err) => {
  console.error('Помилка наповнення:', err);
  process.exit(1);
});
