'use strict';
/**
 * Інтеграційні тести WebSocket-шляхів проти живого сервера.
 * Запуск: node test/ws.js  (сервер має працювати на PORT, типово 3111)
 */

const WebSocket = require('ws');

const PORT = process.env.PORT || 3111;
const BASE = `http://localhost:${PORT}`;
const WSURL = `ws://localhost:${PORT}`;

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

async function j(method, path, body, tokenOrJar) {
  const jar = tokenOrJar instanceof Map ? tokenOrJar : null;
  const token = typeof tokenOrJar === 'string' ? tokenOrJar : null;
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Player-Token'] = token;
  if (jar && jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (jar) {
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (!v || /Max-Age=0/i.test(raw)) jar.delete(k);
      else jar.set(k, v);
    }
  }
  return { status: res.status, body: await res.json() };
}

/** Реєструє акаунт і повертає банк кук — клани доступні лише акаунтам. */
async function account(name) {
  const jar = new Map();
  const email = `${name.toLowerCase()}.${RUN}.${Math.random().toString(36).slice(2, 7)}@example.com`;
  const r = await j('POST', '/api/auth/register',
    { email, password: 'Zahyst7Kvitka!', name }, jar);
  if (!r.body.ok) throw new Error(`реєстрація ${name}: ${r.body.error}`);
  return { jar, email, profile: r.body.profile };
}

/**
 * Сокет із буфером вхідних повідомлень.
 *
 * Сервер розсилає "placed" і "turn_start" одним синхронним блоком.
 * Якщо чіпляти слухача лише в момент очікування, друге повідомлення
 * встигає прийти між резолвом промісу й підпискою — і губиться.
 * Тому складаємо все у чергу й вичитуємо з неї.
 */
function open(jar) {
  return new Promise((resolve, reject) => {
    const headers = jar && jar.size
      ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }
      : undefined;
    const w = new WebSocket(WSURL, headers ? { headers } : undefined);
    w._queue = [];
    w._waiters = [];
    w.on('message', (data) => {
      const msg = JSON.parse(data);
      const idx = w._waiters.findIndex((x) => !x.type || x.type === msg.type);
      if (idx >= 0) {
        const [waiter] = w._waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        w._queue.push(msg);
      }
    });
    w.on('open', () => resolve(w));
    w.on('error', reject);
  });
}

function next(w, type, ms = 4000) {
  const idx = w._queue.findIndex((m) => !type || m.type === type);
  if (idx >= 0) return Promise.resolve(w._queue.splice(idx, 1)[0]);

  return new Promise((resolve, reject) => {
    const waiter = { type, resolve };
    waiter.timer = setTimeout(() => {
      const i = w._waiters.indexOf(waiter);
      if (i >= 0) w._waiters.splice(i, 1);
      reject(new Error(`таймаут очікування "${type}"`));
    }, ms);
    w._waiters.push(waiter);
  });
}

/** Скидає буфер — коли тест свідомо ігнорує попередні повідомлення. */
function drain(w) {
  w._queue.length = 0;
}

/**
 * Унікальний суфікс на запуск — щоб теги кланів не конфліктували при повторі.
 * Довжину гарантуємо явно: Math.random().toString(36) інколи дає короткий
 * рядок, і зріз повертав менше символів, ніж треба, — тег виходив невалідним,
 * клан не створювався, а падав уже наступний тест.
 */
const RUN = String(Math.floor(Math.random() * 1000)).padStart(3, '0');

function section(t) {
  console.log(`\n\x1b[1m${t}\x1b[0m`);
}

(async () => {
  const sockets = [];

  section('PvP через WebSocket');
  const host = await open();
  const guest = await open();
  sockets.push(host, guest);

  host.send(JSON.stringify({ type: 'create_room', name: 'Господар', rounds: 3, withBot: false }));
  const created = await next(host, 'room_created');
  ok('кімнату створено', !!created.code, `код ${created.code}`);

  // Перше lobby_update приходить одразу після створення (сам господар).
  // Нас цікавить те, що надійде після приєднання гостя.
  await next(host, 'lobby_update');
  drain(host);

  guest.send(JSON.stringify({ type: 'join_room', code: created.code, name: 'Гість' }));
  const joined = await next(guest, 'room_joined');
  ok('гість приєднався', joined.code === created.code);

  const lobby = await next(host, 'lobby_update');
  ok('лобі оновилось у хоста', lobby.players.length === 2, lobby.players.map((p) => p.name).join(', '));

  host.send(JSON.stringify({ type: 'start_game' }));
  const started = await next(guest, 'game_started');
  ok(
    'гра стартувала',
    started.gameState.nP === 2,
    `поле ${started.gameState.side}×${started.gameState.side}, раундів ${started.gameState.nR}`
  );

  host.send(JSON.stringify({ type: 'roll_dice' }));
  const rolled = await next(host, 'dice_rolled');
  ok('кубики кинуто господарем', rolled.player === 0, rolled.dice.join('×'));

  const [d1, d2] = rolled.dice;

  // Клієнт намагається поставити розмір, який не відповідає кидку.
  // Розмір виводимо з самих кубиків: жорстко зашите 6×6 було б
  // легальним рівно тоді, коли випало 6 і 6, і тест миготів би.
  const fakeH = d1 === 6 ? d1 - 1 : d1 + 1;
  host.send(JSON.stringify({ type: 'place', r: 0, c: 0, w: d2, h: fakeH }));
  const errMsg = await next(host, 'error');
  ok('підроблений розмір відхилено', /позиція/i.test(errMsg.message), `${d2}×${fakeH} замість ${d2}×${d1}`);
  host.send(JSON.stringify({ type: 'place', r: 0, c: 0, w: d2, h: d1 }));
  const placed = await next(guest, 'placed');
  ok('хід зараховано і розіслано всім', placed.player === 0, `+${placed.result.finalPts} очок`);

  const turn = await next(guest, 'turn_start');
  ok('хід перейшов до гостя', turn.gameState.currentPlayer === 1);

  section('Гра з ботом');
  const solo = await open();
  sockets.push(solo);
  solo.send(JSON.stringify({ type: 'create_room', name: 'Соло', rounds: 3, withBot: true, botName: 'Бот' }));
  await next(solo, 'room_created');
  const lob = await next(solo, 'lobby_update');
  ok('бот у лобі', lob.players.some((p) => p.isBot), lob.players.map((p) => p.name).join(' vs '));

  solo.send(JSON.stringify({ type: 'start_game' }));
  await next(solo, 'game_started');
  solo.send(JSON.stringify({ type: 'roll_dice' }));
  const sd = await next(solo, 'dice_rolled');
  solo.send(JSON.stringify({ type: 'place', r: 0, c: 0, w: sd.dice[1], h: sd.dice[0] }));
  await next(solo, 'placed');
  const botMove = await next(solo, 'placed', 8000);
  ok('бот зробив хід', botMove.player === 1, `бот поставив ${botMove.w}×${botMove.h}`);

  section('Трансляція Pixel Art Battle');
  const a = await account('Аня');
  const b = await account('Борис');
  const tA = a.jar;
  const tB = b.jar;
  ok('акаунти створено', !!a.profile && a.profile.isGuest === false, a.email);
  // Перевіряємо підготовку явно: якщо клан не створився, далі впаде
  // трансляція, і причину довелося б шукати не там, де вона є.
  // openJoin: тег більше не є перепусткою — звичайний вступ створює
  // заявку, яку має схвалити керівництво. Тут нас цікавить трансляція,
  // а не модерація, тому клан навмисно відкритий.
  const made = await j('POST', '/api/clans', { name: 'Тестклан', tag: 'T' + RUN, openJoin: true }, tA);
  ok('клан для трансляції створено', made.body.ok, made.body.error || `[T${RUN}]`);
  const joinedClan = await j('POST', '/api/clans/join', { tag: 'T' + RUN }, tB);
  ok('другий гравець у клані', joinedClan.body.ok, joinedClan.body.error || '');
  const ev = (await j('GET', '/api/battle?period=weekly', null, tA)).body.event;

  // Куку сесії несе саме рукостискання — токенів у повідомленні немає.
  const wsA = await open(tA);
  const wsB = await open(tB);
  sockets.push(wsA, wsB);
  wsA.send(JSON.stringify({ type: 'battle_subscribe' }));
  wsB.send(JSON.stringify({ type: 'battle_subscribe' }));
  const subA = await next(wsA, 'battle_subscribed');
  const subB = await next(wsB, 'battle_subscribed');
  ok('обидва підписані на клан', !!subA.clanId && subA.clanId === subB.clanId);

  const listening = next(wsB, 'battle_paint', 5000);
  await j('POST', '/api/battle/roll', { eventId: ev.id }, tA);
  const painted = await j('POST', '/api/battle/paint', { eventId: ev.id, r: 2, c: 2, rot: false, color: 0 }, tA);
  ok('Аня намалювала', painted.body.ok, painted.body.error || '');
  const bcast = await listening;
  ok(
    'Борис отримав трансляцію',
    bcast.by.name === 'Аня' && bcast.cell.r === 2,
    `від ${bcast.by.name} у (${bcast.cell.r},${bcast.cell.c})`
  );

  // Ізоляція: сусідній клан не має бачити чужі мазки.
  const c = await account('Чужий');
  await j('POST', '/api/clans', { name: 'Інший', tag: 'O' + RUN }, c.jar);
  const wsC = await open(c.jar);
  sockets.push(wsC);
  wsC.send(JSON.stringify({ type: 'battle_subscribe' }));
  await next(wsC, 'battle_subscribed');

  drain(wsC);
  await j('POST', '/api/battle/roll', { eventId: ev.id }, tB);
  await j('POST', '/api/battle/paint', { eventId: ev.id, r: 5, c: 5, rot: false, color: 1 }, tB);
  await new Promise((r) => setTimeout(r, 700));
  const leaked = wsC._queue.some((m) => m.type === 'battle_paint');
  ok('чужий клан НЕ отримує трансляцію', !leaked);

  section('Гість не бачить трансляції клану');
  const guestWs = await open();
  sockets.push(guestWs);
  guestWs.send(JSON.stringify({ type: 'battle_subscribe' }));
  const guestSub = await next(guestWs, 'battle_subscribed');
  ok('гість підписується без клану', guestSub.clanId === null);

  section('Кулдаун');
  const cd = await j('POST', '/api/battle/roll', { eventId: ev.id }, tA);
  ok(
    'кулдаун повертає waitMs',
    cd.status === 429 && typeof cd.body.waitMs === 'number',
    `чекати ${cd.body.waitMs}мс`
  );

  section('Регресія: тіло запиту не перейменовує гравця');
  const victim = await account('Іван');
  const tV = victim.jar;
  await j('POST', '/api/clans', { name: 'Назва Клану', tag: 'Z' + RUN }, tV);
  const after = await j('GET', '/api/me', null, tV);
  ok(
    'створення клану не змінює ім\'я гравця',
    after.body.profile.name === 'Іван',
    `ім'я: ${after.body.profile.name}`
  );
  ok('клан усе одно названо правильно', after.body.profile.clan?.tag === 'Z' + RUN);

  sockets.forEach((w) => w.close());
  console.log(`\n${'─'.repeat(56)}`);
  console.log(`\x1b[1mПідсумок WS:\x1b[0m ${pass} пройдено, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});
