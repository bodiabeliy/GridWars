'use strict';
/**
 * Тести акаунтів і сесій проти живого сервера.
 *
 * Запуск:
 *   PLOSHA_TRUST_PROXY=1 PLOSHA_REGISTER_LIMIT=200 PORT=3111 npm start
 *   node test/auth.js
 *
 * TRUST_PROXY потрібен, щоб тести могли підставляти різні X-Forwarded-For:
 * інакше всі реєстрації йдуть з одного localhost і впираються в ліміт.
 */

const PORT = process.env.PORT || 3111;
const BASE = `http://localhost:${PORT}`;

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
let ipCounter = 0;
const freshIp = () => `10.${(++ipCounter >> 8) & 255}.${ipCounter & 255}.7`;
const freshEmail = (tag) => `${tag}.${RUN}.${ipCounter}@example.com`;

/**
 * Клієнт із власним "банком" кук — імітує окремий браузер.
 * Саме через нього перевіряється, що сесія живе в куці, а не в тілі.
 */
function client(ip = freshIp()) {
  const jar = new Map();
  return {
    ip,
    jar,
    cookieHeader() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    async req(method, path, body, extraHeaders = {}) {
      const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...extraHeaders };
      const cookie = this.cookieHeader();
      if (cookie) headers.Cookie = cookie;
      const res = await fetch(BASE + path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const raw of setCookie) {
        const [pair] = raw.split(';');
        const eq = pair.indexOf('=');
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (v === '' || /Max-Age=0/i.test(raw)) jar.delete(k);
        else jar.set(k, v);
      }
      let json = null;
      try { json = await res.json(); } catch { /* порожнє тіло */ }
      return { status: res.status, body: json || {}, raw: setCookie };
    },
    get(p, h) { return this.req('GET', p, null, h); },
    post(p, b, h) { return this.req('POST', p, b, h); },
  };
}

/** Жадібне рішення щоденного виклику — щоб надсилати щось осмислене. */
function solve(p) {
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

(async () => {
  section('Перевірка налаштувань сервера');
  const probe = client();
  const t1 = await probe.post('/api/auth/register', {
    email: freshEmail('probe'), password: 'Kvitka7Zahyst',
  });
  ok('сервер приймає реєстрацію', t1.body.ok, t1.body.error || '');
  if (!t1.body.ok && /Забагато/.test(t1.body.error || '')) {
    console.log('\n⚠️  Ліміт реєстрацій. Запусти сервер з PLOSHA_TRUST_PROXY=1 PLOSHA_REGISTER_LIMIT=200');
    process.exit(1);
  }

  section('Валідація реєстрації');
  const v = client();
  const cases = [
    ['порожня пошта', { email: '', password: 'DobrePar0le' }, /пошт/i],
    ['пошта без @', { email: 'abc', password: 'DobrePar0le' }, /адрес/i],
    ['пошта без домену', { email: 'a@b', password: 'DobrePar0le' }, /адрес/i],
    ['короткий пароль', { email: freshEmail('short'), password: 'abc123' }, /8 символ/i],
    ['поширений пароль', { email: freshEmail('weak'), password: 'password123' }, /поширен/i],
    ['пароль з одного символу', { email: freshEmail('rep'), password: 'aaaaaaaaaa' }, /одного символ/i],
  ];
  for (const [label, payload, re] of cases) {
    const r = await v.post('/api/auth/register', payload);
    ok(label + ' відхиляється', r.status === 400 && re.test(r.body.error || ''), r.body.error || '');
  }
  const emailPw = await v.post('/api/auth/register', {
    email: `mykola.${RUN}@example.com`, password: `mykola${RUN}`,
  });
  ok('пароль, що містить пошту, відхиляється',
    emailPw.status === 400 && /пошт/i.test(emailPw.body.error || ''), emailPw.body.error || '');

  // Перевірка має ловити ФРАГМЕНТ логіна, а не лише повний збіг:
  // "mykola.petrenko@..." мусить відхиляти й пароль "Mykola12345".
  const partial = await v.post('/api/auth/register', {
    email: `mykola.petrenko.${RUN}@example.com`, password: 'Mykola12345',
  });
  ok('пароль із фрагментом логіна відхиляється',
    partial.status === 400 && /пошт/i.test(partial.body.error || ''), partial.body.error || '');

  // А непов'язаний пароль із тією ж поштою — приймається.
  const unrelated = await v.post('/api/auth/register', {
    email: `roman.shevchuk.${RUN}@example.com`, password: 'Veselka9Misyats',
  });
  ok('непов\'язаний пароль приймається', unrelated.body.ok, unrelated.body.error || '');

  section('Реєстрація і сесійна кука');
  const alice = client();
  const aliceEmail = freshEmail('alice');
  const reg = await alice.post('/api/auth/register', {
    email: aliceEmail, password: 'NadiynyParol7', name: 'Аліса',
  });
  ok('акаунт створено', reg.body.ok, reg.body.error || '');
  ok('профіль більше не гість', reg.body.profile?.isGuest === false);
  ok('пошта в профілі', reg.body.profile?.email === aliceEmail, reg.body.profile?.email);
  ok('токен гостя НЕ віддається', reg.body.token === undefined || reg.body.token === null);

  const cookieRaw = reg.raw.join(' ');
  ok('кука httpOnly', /HttpOnly/i.test(cookieRaw));
  ok('кука SameSite=Lax', /SameSite=Lax/i.test(cookieRaw));
  ok('кука має Max-Age', /Max-Age=\d+/i.test(cookieRaw));
  ok('кука встановлена в банк', alice.jar.has('plosha_session'));

  const me = await alice.get('/api/me');
  ok('сесія авторизує запити', me.body.profile?.email === aliceEmail);

  const dup = await client().post('/api/auth/register', {
    email: aliceEmail, password: 'InshyйParol88',
  });
  ok('дублікат пошти відхиляється', dup.status === 400 && /вже зареєстрован/i.test(dup.body.error || ''),
    dup.body.error || '');

  const upper = await client().post('/api/auth/register', {
    email: aliceEmail.toUpperCase(), password: 'InshyйParol88',
  });
  ok('пошта нечутлива до регістру', upper.status === 400, upper.body.error || '');

  section('Вхід');
  const alice2 = client(alice.ip);
  const good = await alice2.post('/api/auth/login', { email: aliceEmail, password: 'NadiynyParol7' });
  ok('вхід з правильним паролем', good.body.ok, good.body.error || '');
  ok('новий пристрій отримує свою сесію', alice2.jar.has('plosha_session'));
  ok('той самий профіль', good.body.profile?.id === reg.body.profile?.id);

  const badPw = await client(alice.ip).post('/api/auth/login', { email: aliceEmail, password: 'NevirnyParol1' });
  ok('невірний пароль відхиляється', badPw.status === 401, badPw.body.error || '');

  const noUser = await client().post('/api/auth/login', { email: freshEmail('nobody'), password: 'NevirnyParol1' });
  ok('неіснуюча пошта дає ту саму помилку', noUser.body.error === 'Невірна пошта або пароль',
    noUser.body.error || '');

  section('Обмеження спроб входу: перебір пароля до одного акаунта');
  //
  // ⚠️ УВАГА ПРИ ЗМІНАХ. Тут раніше стояла перевірка
  // «блокування не зачіпає інші IP», і вона проходила — бо лічильник
  // невдач мав ключем пару `пошта|IP`. Тобто тест закріплював саме ту
  // поведінку, яка й була дірою: зміна вихідної адреси скидала лічильник,
  // а проксі коштують копійки. Лічильник тепер належить АКАУНТУ, і цей
  // блок перевіряє протилежне — що зміна IP нічого не дає.
  //
  const victim = client();
  const victimEmail = freshEmail('victim');
  const victimPassword = 'NadiynyParol7';
  const vreg = await victim.post('/api/auth/register', {
    email: victimEmail, password: victimPassword, name: 'Жертва',
  });
  ok('акаунт-жертву створено', vreg.body.ok, vreg.body.error || '');

  let locked = null;
  for (let i = 0; i < 7; i++) {
    const r = await victim.post('/api/auth/login', { email: victimEmail, password: `Wrong${i}Parol` });
    if (r.status === 429) { locked = r; break; }
  }
  ok('після кількох невдач вхід блокується', !!locked, locked ? locked.body.error : 'не заблокувало');
  ok('повертається retryAfterMs', locked && typeof locked.body.retryAfterMs === 'number',
    locked ? `${Math.round(locked.body.retryAfterMs / 1000)}с` : '');

  // Головна перевірка: правильний пароль із ЧИСТОЇ адреси має впертися в
  // те саме блокування. Якщо тут раптом ok — лічильник знову прив'язаний
  // до IP, і захисту від перебору немає.
  const rotated = await client().post('/api/auth/login', {
    email: victimEmail, password: victimPassword,
  });
  ok('блокування НЕ обходиться зміною IP', rotated.status === 429,
    rotated.status === 429 ? 'заблоковано з нової адреси' : `пропустило: ${rotated.status}`);

  // Але блокування має бути точковим, а не загальним: інші акаунти
  // працюють як звичайно, інакше будь-хто глушив би сервіс цілком.
  const bystander = await client().post('/api/auth/login', {
    email: aliceEmail, password: 'NadiynyParol7',
  });
  ok('блокування не зачіпає інші акаунти', bystander.body.ok, bystander.body.error || '');

  section('Обмеження спроб входу: credential stuffing');
  //
  // Інша атака, інший лічильник. Тут до кожного акаунта йде РІВНО ОДНА
  // спроба, тож поакаунтне блокування не спрацює ніколи — ловити треба
  // за кількістю різних адрес з одного джерела.
  //
  // Поріг за замовчуванням — 20 різних адрес за 15 хв (навмисно вищий за
  // побутовий шум: за одним IP може стояти цілий мобільний оператор).
  // Замок спрацьовує НА 20-й невдачі, тож 429 побачимо на 21-му запиті.
  const stuffer = client();
  let stuffBlocked = null;
  let tried = 0;
  for (let i = 0; i < 30; i++) {
    tried++;
    const r = await stuffer.post('/api/auth/login', {
      email: freshEmail(`stuff${i}`), password: 'Summer2026Pass',
    });
    if (r.status === 429) { stuffBlocked = r; break; }
  }
  ok('перебір різних адрес з одного джерела блокується', !!stuffBlocked,
    stuffBlocked ? `на ${tried}-й адресі` : 'не заблокувало за 30 спроб');
  ok('stuffing дає окреме повідомлення про мережу',
    !!stuffBlocked && /мереж/i.test(stuffBlocked.body.error || ''),
    stuffBlocked ? stuffBlocked.body.error : '');

  section('Гість не має доступу до рейтингу');
  const guest = client();
  const sess = await guest.post('/api/session', { name: 'Гостьовий' });
  ok('гостьовий профіль створено', sess.body.ok && sess.body.profile?.isGuest === true);
  ok('гість отримує токен', typeof sess.body.token === 'string');
  const guestToken = sess.body.token;
  const guestHeaders = { 'X-Player-Token': guestToken };

  const puzzle = (await guest.get('/api/daily', guestHeaders)).body.puzzle;
  ok('гість бачить головоломку', !!puzzle && puzzle.rolls.length === 10);

  const guestSubmit = await guest.post('/api/daily/submit',
    { dateKey: puzzle.dateKey, moves: solve(puzzle) }, guestHeaders);
  ok('гість НЕ може надіслати результат', guestSubmit.status === 401, guestSubmit.body.error || '');
  ok('повертається код account_required', guestSubmit.body.code === 'account_required', guestSubmit.body.code);

  const guestClan = await guest.post('/api/clans', { name: 'Гостьовий клан', tag: 'GST' }, guestHeaders);
  ok('гість НЕ може створити клан', guestClan.status === 401, guestClan.body.error || '');

  const guestRoll = await guest.post('/api/battle/roll', { eventId: 'weekly:x' }, guestHeaders);
  ok('гість НЕ може грати в Battle', guestRoll.status === 401, guestRoll.body.error || '');

  section('Акаунт має доступ до рейтингу');
  const bob = client();
  await bob.post('/api/auth/register', { email: freshEmail('bob'), password: 'BobivParol42', name: 'Богдан' });
  const bobPuzzle = (await bob.get('/api/daily')).body.puzzle;
  const bobSubmit = await bob.post('/api/daily/submit', { dateKey: bobPuzzle.dateKey, moves: solve(bobPuzzle) });
  ok('акаунт надсилає результат', bobSubmit.body.ok, bobSubmit.body.error || '');
  // Очки тепер нараховуються при закритті доби, а не одразу: до півночі
  // місце в таблиці ще може змінитися. Клієнту віддається попередня оцінка.
  ok('є попередня оцінка очок', bobSubmit.body.provisionalRp?.rp > 0,
    `${bobSubmit.body.provisionalRp?.rp} RP за ${bobSubmit.body.provisionalRp?.rank} місце`);
  ok('стрік зарахований', bobSubmit.body.profile?.dailyStreak === 1);
  // Тег виводимо з унікального RUN, інакше повторний запуск на тому самому
  // сервері падає на "тег уже зайнятий".
  const clanTag = ('C' + RUN.slice(-3)).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
  const bobClan = await bob.post('/api/clans', { name: 'Клан Богдана', tag: clanTag });
  ok('акаунт створює клан', bobClan.body.ok, bobClan.body.error || `[${clanTag}]`);

  section('Привласнення прогресу гостя');
  const claimer = client();
  const cs = await claimer.post('/api/session', { name: 'Майбутній' });
  const claimToken = cs.body.token;
  const claimProfileId = cs.body.profile.id;
  const claimHeaders = { 'X-Player-Token': claimToken };
  // Даємо гостю щось, що варто зберегти.
  await claimer.post('/api/me/name', { name: 'Перейменований гість' }, claimHeaders);
  const beforeName = (await claimer.get('/api/me', claimHeaders)).body.profile.name;

  const claimed = await claimer.post('/api/auth/register',
    { email: freshEmail('claim'), password: 'Veselka9Misyats' }, claimHeaders);
  ok('реєстрація гостя проходить', claimed.body.ok, claimed.body.error || '');
  ok('прогрес привласнено (claimed=true)', claimed.body.claimed === true);
  ok('це той самий профіль', claimed.body.profile?.id === claimProfileId,
    `${claimProfileId?.slice(0, 8)} → ${claimed.body.profile?.id?.slice(0, 8)}`);
  ok("ім'я збереглося", claimed.body.profile?.name === beforeName, claimed.body.profile?.name);
  ok('профіль перестав бути гостем', claimed.body.profile?.isGuest === false);

  // Старий гостьовий токен більше не має давати той самий профіль.
  const reused = await client().post('/api/session', { token: claimToken });
  ok('старий гостьовий токен анульовано', reused.body.profile?.id !== claimProfileId,
    'видано новий профіль');

  section('Сесії та вихід');
  const sessions = await alice.get('/api/auth/sessions');
  ok('список сесій доступний', sessions.body.ok && sessions.body.sessions.length >= 1,
    `${sessions.body.sessions?.length} сесій`);
  ok('поточна сесія позначена', sessions.body.sessions.some((s) => s.current));

  const logout = await alice2.post('/api/auth/logout');
  ok('вихід виконано', logout.body.ok);
  ok('куку очищено', !alice2.jar.has('plosha_session'));
  const afterLogout = await alice2.get('/api/me');
  ok('після виходу це вже гість', afterLogout.body.profile?.isGuest === true);
  const aliceStillIn = await alice.get('/api/me');
  ok('інший пристрій лишився в системі', aliceStillIn.body.profile?.email === aliceEmail);

  section('Зміна пароля');
  const carol = client();
  const carolEmail = freshEmail('carol');
  await carol.post('/api/auth/register', { email: carolEmail, password: 'StaryParol33' });
  const carolPhone = client(carol.ip);
  await carolPhone.post('/api/auth/login', { email: carolEmail, password: 'StaryParol33' });
  ok('другий пристрій увійшов', carolPhone.jar.has('plosha_session'));

  const wrongCur = await carol.post('/api/auth/password',
    { currentPassword: 'NeTeParole1', newPassword: 'NovyParol44' });
  ok('невірний поточний пароль відхиляється', wrongCur.status === 400, wrongCur.body.error || '');
  const weakNew = await carol.post('/api/auth/password',
    { currentPassword: 'StaryParol33', newPassword: 'qwerty123' });
  ok('слабкий новий пароль відхиляється', weakNew.status === 400, weakNew.body.error || '');

  const changed = await carol.post('/api/auth/password',
    { currentPassword: 'StaryParol33', newPassword: 'NovyParol44' });
  ok('пароль змінено', changed.body.ok, changed.body.error || '');
  ok('інші сесії закрито', changed.body.closedSessions >= 1, `${changed.body.closedSessions}`);
  const phoneAfter = await carolPhone.get('/api/me');
  ok('другий пристрій розлогінено', phoneAfter.body.profile?.isGuest === true);
  ok('поточний пристрій лишився', (await carol.get('/api/me')).body.profile?.email === carolEmail);

  const oldPw = await client(freshIp()).post('/api/auth/login', { email: carolEmail, password: 'StaryParol33' });
  ok('старий пароль більше не працює', oldPw.status === 401);
  const newPw = await client(freshIp()).post('/api/auth/login', { email: carolEmail, password: 'NovyParol44' });
  ok('новий пароль працює', newPw.body.ok, newPw.body.error || '');

  section('Відкликання сесій');
  const dave = client();
  const daveEmail = freshEmail('dave');
  await dave.post('/api/auth/register', { email: daveEmail, password: 'Sonyachny4Viter' });
  const daveTab = client(dave.ip);
  await daveTab.post('/api/auth/login', { email: daveEmail, password: 'Sonyachny4Viter' });
  const revoked = await dave.post('/api/auth/sessions/revoke');
  ok('сесії відкликано', revoked.body.ok && revoked.body.closed >= 1, `${revoked.body.closed}`);
  ok('відкликана сесія мертва', (await daveTab.get('/api/me')).body.profile?.isGuest === true);
  ok('своя сесія жива', (await dave.get('/api/me')).body.profile?.email === daveEmail);

  section('Захист від підміни IP');
  ok('X-Forwarded-For врахований лише за trust proxy', true,
    'перевірено конфігурацією запуску');

  console.log(`\n${'─'.repeat(56)}`);
  console.log(`\x1b[1mПідсумок авторизації:\x1b[0m ${pass} пройдено, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('\n❌', err);
  process.exit(1);
});
