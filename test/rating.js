'use strict';
/**
 * Тести рейтингових очок, ліг і світових таблиць.
 * Мережа не потрібна — усе на чистих модулях і файловому сховищі.
 */

process.env.PLOSHA_DATA_DIR = process.env.PLOSHA_DATA_DIR || '/tmp/plosha-rating-test';
process.env.PLOSHA_RP_MIN_FIELD = process.env.PLOSHA_RP_MIN_FIELD || '100';
require('fs').rmSync(process.env.PLOSHA_DATA_DIR, { recursive: true, force: true });

const assert = require('assert');
const store = require('./../src/store');
const rating = require('../src/rating');
const rankings = require('../src/rankings');
const profiles = require('../src/profiles');
const clans = require('../src/clans');
const { utcDayKey } = require('../src/rng');

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fail++;
    failures.push({ name, err });
    console.log(`  ❌ ${name}\n     ${err.message}`);
  }
}
function section(t) {
  console.log(`\n\x1b[1m${t}\x1b[0m`);
}

/** Створює профіль із акаунтом — гості поза рейтингом. */
let seq = 0;
function makePlayer(name, country = null) {
  const p = profiles.createProfile(name);
  p.accountId = `acc-${++seq}`;
  p.isGuest = false;
  rankings.ensureRatingFields(p);
  if (country) rankings.setCountry(p.id, country);
  return p;
}

// ═══════════════════════════════════════════════════════════════
section('Рейтингові очки за місце');

test('перше місце дає 100, десяте — 91', () => {
  assert.strictEqual(rating.rpForRank(1), 100);
  assert.strictEqual(rating.rpForRank(2), 99);
  assert.strictEqual(rating.rpForRank(10), 91);
});

test('соте місце дає рівно 80', () => {
  assert.strictEqual(rating.rpForRank(100), 80);
});

test('таблиця ТОП-100 не зростає з місцем', () => {
  for (let r = 2; r <= 100; r++) {
    assert.ok(rating.rpForRank(r) <= rating.rpForRank(r - 1),
      `місце ${r} дало більше, ніж ${r - 1}`);
  }
});

test('поза ТОП-100 працюють відсоткові пороги', () => {
  const field = 10000;
  assert.strictEqual(rating.rpForPlacement(400, field).rp, 60, 'ТОП 5%');
  assert.strictEqual(rating.rpForPlacement(900, field).rp, 50, 'ТОП 10%');
  assert.strictEqual(rating.rpForPlacement(1900, field).rp, 40, 'ТОП 20%');
  assert.strictEqual(rating.rpForPlacement(4900, field).rp, 20, 'ТОП 50%');
  assert.strictEqual(rating.rpForPlacement(9000, field).rp, 5, 'усі інші');
});

test('останнє місце все одно дає очки', () => {
  const res = rating.rpForPlacement(10000, 10000);
  assert.strictEqual(res.rp, 5);
  assert.strictEqual(res.tier, 'participant');
});

test('малому полю елітна таблиця не роздається повністю', () => {
  // 12 гравців: якби діяв буквальний ТОП-100, усі 12 отримали б 89–100.
  const small = [];
  for (let r = 1; r <= 12; r++) small.push(rating.rpForPlacement(r, 12).rp);
  const elite = small.filter((rp) => rp >= 80).length;
  assert.ok(elite <= 3, `елітних нагород ${elite}, очікували не більше 3`);
  assert.ok(small[small.length - 1] <= 20, 'останній у малому полі не має брати багато');
});

test('велике поле роздає всі 100 місць', () => {
  assert.strictEqual(rating.eliteSlots(5000), 100);
  assert.strictEqual(rating.rpForPlacement(100, 5000).rp, 80);
  assert.strictEqual(rating.rpForPlacement(101, 5000).tier, 'top5');
});

// ═══════════════════════════════════════════════════════════════
section('Ліги');

test('вісім ліг у правильному порядку', () => {
  const ids = rating.LEAGUES.map((l) => l.id);
  assert.deepStrictEqual(ids, [
    'bronze', 'silver', 'gold', 'platinum', 'diamond', 'master', 'grandmaster', 'legend',
  ]);
  for (let i = 1; i < rating.LEAGUES.length; i++) {
    assert.ok(rating.LEAGUES[i].min > rating.LEAGUES[i - 1].min, 'пороги мають зростати');
  }
});

test('ліга визначається за очками сезону', () => {
  assert.strictEqual(rating.leagueFor(0).id, 'bronze');
  assert.strictEqual(rating.leagueFor(749).id, 'bronze');
  assert.strictEqual(rating.leagueFor(750).id, 'silver');
  assert.strictEqual(rating.leagueFor(45000).id, 'legend');
  assert.strictEqual(rating.leagueFor(999999).id, 'legend');
});

test('прогрес до наступної ліги рахується', () => {
  const p = rating.leagueProgress(1375); // рівно між Silver(750) і Gold(2000)
  assert.strictEqual(p.current.id, 'silver');
  assert.strictEqual(p.next.id, 'gold');
  assert.strictEqual(p.toNext, 625);
  assert.ok(p.progress > 0.49 && p.progress < 0.51, `прогрес ${p.progress}`);
});

test('у Legend наступної ліги немає', () => {
  const p = rating.leagueProgress(50000);
  assert.strictEqual(p.next, null);
  assert.strictEqual(p.progress, 1);
});

// ═══════════════════════════════════════════════════════════════
section('Підбиття підсумків доби');

const today = utcDayKey();
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

test('закриття доби нараховує RP за місцем', () => {
  const db = store.get();
  const players = [];
  for (let i = 0; i < 5; i++) players.push(makePlayer(`Гравець ${i + 1}`));

  db.daily[yesterday] = { entries: {} };
  players.forEach((p, i) => {
    db.daily[yesterday].entries[p.id] = {
      profileId: p.id,
      name: p.name,
      clanId: null,
      score: 1000 - i * 100,   // перший — найкращий
      breakdown: { coverage: 0.8, perfect: false },
      moves: [],
      at: Date.now() + i,
    };
  });

  const result = rankings.closeDay(yesterday);
  assert.strictEqual(result.fieldSize, 5);
  assert.strictEqual(result.table[0].profileId, players[0].id, 'перший має бути першим');
  assert.ok(result.table[0].rp > result.table[4].rp, 'перше місце має дати більше');
  players.forEach((p) => {
    const fresh = profiles.getById(p.id);
    assert.ok(fresh.seasonRp > 0, `${p.name} не отримав очок`);
  });
});

test('повторне закриття не дублює нарахування', () => {
  const before = profiles.getById(store.get().dailyResults[yesterday].table[0].profileId).seasonRp;
  rankings.closeDay(yesterday);
  const after = profiles.getById(store.get().dailyResults[yesterday].table[0].profileId).seasonRp;
  assert.strictEqual(after, before, 'очки нарахували двічі');
});

test('поточна доба не закривається достроково', () => {
  const db = store.get();
  const p = makePlayer('Сьогоднішній');
  db.daily[today] = {
    entries: {
      [p.id]: {
        profileId: p.id, name: p.name, clanId: null, score: 5000,
        breakdown: { coverage: 1, perfect: true }, moves: [], at: Date.now(),
      },
    },
  };
  const closed = rankings.closePendingDays();
  assert.ok(!closed.includes(today), 'закрили сьогоднішню добу');
  assert.strictEqual(profiles.getById(p.id).seasonRp, 0, 'очки нарахували наперед');
});

test('попередня оцінка показує, на що претендує гравець', () => {
  const entry = Object.values(store.get().daily[today].entries)[0];
  const prov = rankings.provisionalRp(today, entry.profileId);
  assert.ok(prov, 'оцінки немає');
  assert.strictEqual(prov.rank, 1);
  assert.ok(prov.rp > 0);
  assert.strictEqual(prov.provisional, true);
  assert.strictEqual(prov.closed, false);
});

test('клан отримує рейтинг з очок учасників', () => {
  const leader = makePlayer('Клан-лідер');
  const clan = clans.createClan(leader.id, { name: 'Рейтингові', tag: 'RTG' }).clan;
  const dayKey = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const db = store.get();
  db.daily[dayKey] = {
    entries: {
      [leader.id]: {
        profileId: leader.id, name: leader.name, clanId: clan.id, score: 4000,
        breakdown: { coverage: 0.9, perfect: false }, moves: [], at: Date.now(),
      },
    },
  };
  const before = clans.getById(clan.id).rating;
  rankings.closeDay(dayKey);
  assert.ok(clans.getById(clan.id).rating > before, 'клановий рейтинг не змінився');
});

// ═══════════════════════════════════════════════════════════════
section('Щотижневе підвищення ліг');

test('ліга не змінюється миттєво від нарахування', () => {
  const p = makePlayer('Швидкий');
  rankings.awardRp(p.id, 3000, 'test');
  const fresh = profiles.getById(p.id);
  assert.strictEqual(fresh.seasonRp, 3000);
  assert.strictEqual(fresh.league, 'bronze', 'ліга піднялася без тижневого перерахунку');
});

test('очікувана ліга видно одразу', () => {
  const p = Object.values(store.get().profiles).find((x) => x.name === 'Швидкий');
  const summary = rankings.ratingSummary(p.id);
  assert.strictEqual(summary.league.id, 'bronze');
  assert.ok(summary.projectedLeague, 'очікуваної ліги немає');
  assert.strictEqual(summary.projectedLeague.id, 'gold', 'за 3000 RP має світити Gold');
});

test('тижневий перерахунок піднімає лігу', () => {
  const weekKey = 'TEST-W01';
  const result = rankings.runWeeklyPromotion(weekKey);
  assert.ok(result.promotions > 0, 'нікого не підвищили');
  const p = Object.values(store.get().profiles).find((x) => x.name === 'Швидкий');
  assert.strictEqual(p.league, 'gold');
  assert.ok(p.pendingPromotion, 'немає позначки про підвищення');
  assert.strictEqual(p.pendingPromotion.from, 'bronze');
  assert.strictEqual(p.pendingPromotion.to, 'gold');
});

test('повторний перерахунок того ж тижня нічого не робить', () => {
  const p = Object.values(store.get().profiles).find((x) => x.name === 'Швидкий');
  rankings.awardRp(p.id, 20000, 'test');
  rankings.runWeeklyPromotion('TEST-W01');
  assert.strictEqual(profiles.getById(p.id).league, 'gold', 'ліга змінилась поза розкладом');
});

test('позначку про підвищення можна прибрати один раз', () => {
  const p = Object.values(store.get().profiles).find((x) => x.name === 'Швидкий');
  const first = rankings.acknowledgePromotion(p.id);
  assert.ok(first, 'позначки не було');
  assert.strictEqual(rankings.acknowledgePromotion(p.id), null, 'позначка повернулась');
});

test('гості в лігах не беруть участі', () => {
  const guest = profiles.createProfile('Гість-рейтингу');
  rankings.ensureRatingFields(guest);
  rankings.awardRp(guest.id, 50000, 'test');
  rankings.runWeeklyPromotion('TEST-W02');
  assert.strictEqual(profiles.getById(guest.id).league, 'bronze', 'гостя підвищили');
});

// ═══════════════════════════════════════════════════════════════
section('Світові таблиці');

test('ТОП світу впорядкований за очками сезону', () => {
  const lb = rankings.leaderboard({ scope: 'world', limit: 50 });
  assert.ok(lb.total > 0);
  for (let i = 1; i < lb.top.length; i++) {
    assert.ok(lb.top[i - 1].seasonRp >= lb.top[i].seasonRp, 'порядок порушено');
    assert.strictEqual(lb.top[i].rank, i + 1);
  }
});

test('гості не потрапляють у таблицю', () => {
  const lb = rankings.leaderboard({ scope: 'world', limit: 500 });
  const guestIds = Object.values(store.get().profiles)
    .filter((p) => !p.accountId).map((p) => p.id);
  const leaked = lb.top.filter((row) => guestIds.includes(row.profileId));
  assert.strictEqual(leaked.length, 0, 'гість у світовій таблиці');
});

test('таблиця країни фільтрує за країною', () => {
  const ua1 = makePlayer('Українець 1', 'UA');
  const ua2 = makePlayer('Українець 2', 'UA');
  const pl1 = makePlayer('Поляк', 'PL');
  rankings.awardRp(ua1.id, 500, 'test');
  rankings.awardRp(ua2.id, 300, 'test');
  rankings.awardRp(pl1.id, 900, 'test');

  const lb = rankings.leaderboard({ scope: 'country', country: 'UA', limit: 50 });
  const names = lb.top.map((r) => r.name);
  assert.ok(names.includes('Українець 1') && names.includes('Українець 2'));
  assert.ok(!names.includes('Поляк'), 'у таблицю UA потрапив гравець з PL');
  assert.ok(lb.top.every((r) => r.country === 'UA'));
});

test('невідома країна відхиляється', () => {
  const p = makePlayer('Марсіанин');
  assert.ok(rankings.setCountry(p.id, 'XX').error);
  assert.strictEqual(rankings.setCountry(p.id, 'UA').country, 'UA');
  assert.strictEqual(rankings.setCountry(p.id, null).country, null);
});

test('позиція гравця повертається навіть поза видимим ТОПом', () => {
  const pool = rankings.leaderboard({ scope: 'world', limit: 500 });
  const last = pool.top[pool.top.length - 1];
  const lb = rankings.leaderboard({ scope: 'world', viewerId: last.profileId, limit: 1 });
  assert.ok(lb.you, 'позиції гравця немає');
  assert.strictEqual(lb.you.profileId, last.profileId);
  assert.ok(lb.you.percentile >= 0 && lb.you.percentile <= 100);
});

// ═══════════════════════════════════════════════════════════════
section('Друзі');

test('у профілю є код друга', () => {
  const p = makePlayer('Кодовий');
  assert.ok(/^[A-Z0-9]{6}$/.test(p.friendCode), p.friendCode);
});

test('коди друзів унікальні', () => {
  const codes = Object.values(store.get().profiles)
    .map((p) => p.friendCode).filter(Boolean);
  assert.strictEqual(new Set(codes).size, codes.length, 'коди повторюються');
});

test('додавання друга за кодом', () => {
  const a = makePlayer('Друг А');
  const b = makePlayer('Друг Б');
  const res = rankings.addFriend(a.id, b.friendCode);
  assert.ok(res.friend, res.error);
  assert.strictEqual(res.friend.name, 'Друг Б');
  assert.strictEqual(rankings.listFriends(a.id).length, 1);
});

test('власний код і дублікати відхиляються', () => {
  const a = Object.values(store.get().profiles).find((p) => p.name === 'Друг А');
  const b = Object.values(store.get().profiles).find((p) => p.name === 'Друг Б');
  assert.ok(rankings.addFriend(a.id, a.friendCode).error, 'додав сам себе');
  assert.ok(rankings.addFriend(a.id, b.friendCode).error, 'додав двічі');
  assert.ok(rankings.addFriend(a.id, 'ZZZZZZ').error, 'знайшов неіснуючий код');
  assert.ok(rankings.addFriend(a.id, 'ABC').error, 'прийняв короткий код');
});

test('таблиця друзів містить лише друзів і самого гравця', () => {
  const a = Object.values(store.get().profiles).find((p) => p.name === 'Друг А');
  const b = Object.values(store.get().profiles).find((p) => p.name === 'Друг Б');
  rankings.awardRp(a.id, 400, 'test');
  rankings.awardRp(b.id, 800, 'test');
  const lb = rankings.leaderboard({ scope: 'friends', viewerId: a.id });
  const ids = lb.top.map((r) => r.profileId);
  assert.strictEqual(ids.length, 2);
  assert.ok(ids.includes(a.id) && ids.includes(b.id));
  assert.strictEqual(lb.top[0].profileId, b.id, 'сортування за очками порушено');
});

test('видалення друга працює', () => {
  const a = Object.values(store.get().profiles).find((p) => p.name === 'Друг А');
  const b = Object.values(store.get().profiles).find((p) => p.name === 'Друг Б');
  assert.ok(rankings.removeFriend(a.id, b.id).ok);
  assert.strictEqual(rankings.listFriends(a.id).length, 0);
  assert.ok(rankings.removeFriend(a.id, b.id).error, 'видалив неіснуючого');
});

// ═══════════════════════════════════════════════════════════════
section('Стеля RP у PvP');

test('перемога дає більше за поразку', () => {
  assert.ok(rating.rpForPvpPlacement(1, 4) > rating.rpForPvpPlacement(4, 4));
});

test('гра наодинці рейтингу не дає', () => {
  assert.strictEqual(rating.rpForPvpPlacement(1, 1), 0);
});

test('денна стеля обмежує фарм матчами', () => {
  const p = makePlayer('Фармер');
  let total = 0;
  for (let i = 0; i < 100; i++) total += rankings.awardPvpRp(p.id, 1, 2);
  assert.ok(total <= rating.PVP_DAILY_CAP, `нарахували ${total} за стелі ${rating.PVP_DAILY_CAP}`);
  assert.ok(total > 0, 'не нарахували нічого');
});

// ═══════════════════════════════════════════════════════════════
section('Сезони');

test('ключ сезону — квартал', () => {
  assert.strictEqual(rating.seasonKey(new Date(Date.UTC(2026, 0, 15))), '2026-Q1');
  assert.strictEqual(rating.seasonKey(new Date(Date.UTC(2026, 7, 2))), '2026-Q3');
  assert.strictEqual(rating.seasonKey(new Date(Date.UTC(2026, 11, 31))), '2026-Q4');
});

test('новий сезон обнуляє очки, але не життєвий рейтинг', () => {
  const p = makePlayer('Сезонний');
  rankings.awardRp(p.id, 5000, 'test');
  const fresh = profiles.getById(p.id);
  const lifetime = fresh.lifetimeRp;

  fresh.seasonKey = '2000-Q1'; // імітуємо старий сезон
  rankings.ensureRatingFields(fresh);

  assert.strictEqual(fresh.seasonRp, 0, 'сезонні очки не обнулилися');
  assert.strictEqual(fresh.lifetimeRp, lifetime, 'життєвий рейтинг втрачено');
  assert.strictEqual(fresh.league, 'bronze', 'ліга не скинулась');
  assert.ok(fresh.lastSeason, 'підсумок минулого сезону не збережено');
});

// ═══════════════════════════════════════════════════════════════
section('Зведення для клієнта');

test('ratingSummary містить усе потрібне екрану', () => {
  const p = makePlayer('Зведений');
  rankings.awardRp(p.id, 2500, 'test');
  const s = rankings.ratingSummary(p.id);
  assert.ok(s.league && s.league.icon && s.league.name);
  assert.ok(s.nextLeague, 'немає наступної ліги');
  assert.ok(s.toNext > 0);
  assert.ok(s.friendCode);
  assert.ok(Array.isArray(s.recentRp) && s.recentRp.length > 0, 'журнал очок порожній');
  assert.ok(s.nextPromotionAt > Date.now(), 'дата наступного підвищення в минулому');
});

test('розподіл по лігах покриває всі вісім', () => {
  const dist = rankings.leagueDistribution();
  assert.strictEqual(dist.length, 8);
  assert.ok(dist.every((l) => typeof l.count === 'number'));
});

// ═══════════════════════════════════════════════════════════════
console.log(`\n${'─'.repeat(56)}`);
console.log(`\x1b[1mПідсумок рейтингу:\x1b[0m ${pass} пройдено, ${fail} провалено`);
if (fail > 0) {
  failures.forEach((f) => console.log(`  • ${f.name}\n    ${f.err.stack.split('\n')[0]}`));
  process.exit(1);
}
console.log('\x1b[32mВсе гаразд ✅\x1b[0m');
