'use strict';
/**
 * Димовий тест клієнта у симульованому DOM.
 *
 * Canvas у jsdom немає, тому 2D-контекст підмінюємо заглушкою, яка
 * лише рахує виклики. Мета не в перевірці пікселів, а в тому, щоб
 * прогнати весь код ініціалізації, перемикання екранів і рендеру
 * і зловити реальні помилки: опечатки в id, звернення до null,
 * неузгодженість із відповідями сервера.
 *
 * Запуск: node test/client.js  (сервер має працювати на PORT, типово 3111)
 */

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const PORT = process.env.PORT || 3111;
const BASE = `http://localhost:${PORT}`;
const ROOT = path.join(__dirname, '..', 'public');

let pass = 0;
let fail = 0;
const errors = [];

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

/** Заглушка CanvasRenderingContext2D — приймає все, нічого не малює. */
function makeCtx() {
  const noop = () => {};
  return new Proxy(
    {
      canvas: null,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: '',
      textBaseline: '',
      globalAlpha: 1,
      calls: 0,
      measureText: () => ({ width: 10 }),
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      createPattern: () => null,
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return (...args) => {
          target.calls++;
          return undefined;
        };
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    }
  );
}

async function main() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => {
    errors.push(`jsdom: ${e.message}`);
    if (process.env.TRACE) console.error('\n--- jsdomError ---\n', e.detail?.stack || e.stack);
  });
  virtualConsole.on('error', (...a) => errors.push(`console.error: ${a.join(' ')}`));

  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const { window } = dom;

  // ── Оточення браузера, якого бракує в jsdom
  window.HTMLCanvasElement.prototype.getContext = function getContext() {
    if (!this._ctx) {
      this._ctx = makeCtx();
      this._ctx.canvas = this;
    }
    return this._ctx;
  };
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = (id) => clearTimeout(id);
  window.scrollTo = () => {};
  // Зберігаємо справжній fetch ДО підміни — інакше обгортка викличе сама себе.
  const realFetch = globalThis.fetch;

  // Банк кук. У Node fetch немає жодного: без цього httpOnly-сесія після
  // реєстрації не доживала до наступного запиту, і клієнт знову виглядав
  // гостем. Браузер робить це сам, тут доводиться вручну.
  const cookieJar = new Map();
  window.fetch = async (url, opts = {}) => {
    const headers = new Headers(opts.headers || {});
    if (cookieJar.size) {
      headers.set('Cookie', [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const full = String(url).startsWith('http') ? String(url) : BASE + url;
    const res = await realFetch(full, { ...opts, headers });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (!v || /Max-Age=0/i.test(raw)) cookieJar.delete(k);
      else cookieJar.set(k, v);
    }
    return res;
  };
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: async () => {} },
    configurable: true,
  });
  // Контейнери в jsdom мають нульову ширину — підставляємо реалістичну,
  // інакше PixelCanvas.fit() отримає 0 і порахує безглузді розміри.
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
    get() { return 900; },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
    get() { return 700; },
    configurable: true,
  });
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600, x: 0, y: 0 };
  };

  // ── Глобалі для ESM-модулів, які завантажуємо вручну
  const g = global;
  const saved = {};
  for (const k of ['window', 'document', 'localStorage', 'fetch', 'WebSocket', 'location',
    'navigator', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout']) {
    saved[k] = g[k];
  }
  // Частина глобалей у Node визначена лише через getter (navigator,
  // performance), тому підміняємо їх через defineProperty.
  const define = (key, value) => {
    try {
      g[key] = value;
    } catch {
      Object.defineProperty(g, key, { value, configurable: true, writable: true });
    }
  };
  define('window', window);
  define('document', window.document);
  define('localStorage', window.localStorage);
  define('fetch', window.fetch);
  define('location', window.location);
  define('navigator', window.navigator);
  define('requestAnimationFrame', window.requestAnimationFrame);
  define('cancelAnimationFrame', window.cancelAnimationFrame);
  define('MutationObserver', window.MutationObserver);
  define('HTMLCanvasElement', window.HTMLCanvasElement);
  define('Blob', window.Blob);
  define('URL', window.URL);
  define('Headers', globalThis.Headers);
  // performance навмисно НЕ переносимо з jsdom у глобальний скоуп:
  // його реалізація сама звертається до глобального performance і
  // йде в нескінченну рекурсію. Лишаємо нативний Node-івський і
  // підставляємо його ж у window.
  Object.defineProperty(window, 'performance', {
    value: saved.performance || globalThis.performance,
    configurable: true,
    writable: true,
  });

  // ── Заглушки для запису відео. jsdom не має ні MediaRecorder, ні
  //    captureStream, тому імітуємо їх: збираємо "фрагменти" й перевіряємо,
  //    що конвеєр проходить усі фази й віддає непорожній файл.
  window.HTMLCanvasElement.prototype.captureStream = function captureStream() {
    return { getTracks: () => [{ stop() {} }] };
  };
  window.HTMLCanvasElement.prototype.toBlob = function toBlob(cb) {
    cb(new window.Blob([new Uint8Array(2048)], { type: 'image/png' }));
  };
  class FakeMediaRecorder {
    static isTypeSupported(type) { return /webm/.test(type); }
    constructor(stream, opts) {
      this.stream = stream;
      this.mimeType = opts?.mimeType || 'video/webm';
      this.state = 'inactive';
      recorderLog.push('constructed');
    }
    start() { this.state = 'recording'; recorderLog.push('start'); }
    requestData() {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new window.Blob([new Uint8Array(4096)], { type: this.mimeType }) });
      }
    }
    stop() {
      this.state = 'inactive';
      this.requestData();
      recorderLog.push('stop');
      if (this.onstop) this.onstop();
    }
  }
  const recorderLog = [];
  window.MediaRecorder = FakeMediaRecorder;
  define('MediaRecorder', FakeMediaRecorder);

  // Перехоплюємо завантаження файлу, щоб перевірити ім'я й розмір.
  const downloads = [];
  window.URL.createObjectURL = (blob) => {
    downloads.push({ size: blob.size, type: blob.type });
    return 'blob:fake';
  };
  window.URL.revokeObjectURL = () => {};
  const realCreate = window.document.createElement.bind(window.document);
  window.document.createElement = function createElement(tag, ...rest) {
    const el = realCreate(tag, ...rest);
    if (String(tag).toLowerCase() === 'a') {
      el.click = function click() {
        if (el.download) downloads[downloads.length - 1] &&
          (downloads[downloads.length - 1].name = el.download);
      };
    }
    return el;
  };
  window.document.fonts = { ready: Promise.resolve() };

  // ── Мінімальний WebSocket-клієнт поверх ws
  const RealWS = require('ws');
  g.WebSocket = class extends RealWS {
    constructor(url) {
      super(url.replace('http', 'ws'));
      this.on('open', () => this.onopen && this.onopen());
      this.on('close', () => this.onclose && this.onclose());
      this.on('error', () => this.onerror && this.onerror());
      this.on('message', (d) => this.onmessage && this.onmessage({ data: d.toString() }));
    }
  };
  g.window.WebSocket = g.WebSocket;

  // Проєкт — CommonJS, тому Node не імпортує public/js/*.js як ESM напряму.
  // Копіюємо їх у тимчасову теку з {"type":"module"}, щоб не тримати
  // зайвий package.json усередині того, що віддається браузеру.
  const stage = path.join(require('os').tmpdir(), 'plosha-client-esm');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'package.json'), '{"type":"module"}');
  // Тільки файли верхнього рівня: тека js/admin — це окрема сторінка
  // адмінки, вона не входить в ігрову оболонку й тестується інакше.
  const gameModules = fs.readdirSync(path.join(ROOT, 'js'))
    .filter((f) => f.endsWith('.js') && fs.statSync(path.join(ROOT, 'js', f)).isFile());
  for (const f of gameModules) {
    let src = fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
    // У браузері i18next віддає сервер за абсолютним шляхом; у тесті
    // модулі вантажаться з диска, тому підставляємо локальну копію.
    src = src.replace("from '/vendor/i18next.js'", "from './i18next.js'");
    fs.writeFileSync(path.join(stage, f), src);
  }
  fs.copyFileSync(
    path.join(__dirname, '..', 'node_modules', 'i18next', 'dist', 'esm', 'i18next.js'),
    path.join(stage, 'i18next.js')
  );
  const load = (f) => import(`file://${path.join(stage, f)}`);

  // jsdom повідомляє navigator.languages = ['en-US'], тож застосунок
  // цілком правомірно вибрав би англійську. Для стабільності перевірок
  // фіксуємо українську як явний вибір гравця; перемикання мов
  // перевіряється окремою секцією нижче.
  window.localStorage.setItem('plosha.lang', 'uk');

  section('Завантаження модулів');
  let core;
  let daily;
  let battle;
  let clans;
  let pvp;
  try {
    core = await load('core.js');
    daily = await load('daily.js');
    battle = await load('battle.js');
    clans = await load('clans.js');
    pvp = await load('pvp.js');
    ok('усі 5 модулів імпортовано', true);
  } catch (err) {
    ok('усі 5 модулів імпортовано', false, err.message);
    console.error(err);
    process.exit(1);
  }

  ok('core експортує PixelCanvas', typeof core.PixelCanvas === 'function');
  ok('daily експортує initDaily', typeof daily.initDaily === 'function');
  ok('battle експортує initBattle', typeof battle.initBattle === 'function');
  ok('clans експортує initClans', typeof clans.initClans === 'function');
  ok('pvp експортує initPvP', typeof pvp.initPvP === 'function');

  section('Сесія та ініціалізація');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const profile = await core.initSession('Тестовий гравець');
  ok('сесію створено', !!profile && profile.name === 'Тестовий гравець', profile?.name);
  ok('токен збережено', !!window.localStorage.getItem('plosha.token'));

  // Вантажимо main.js — він сам робить сесію, ініціалізує всі модулі
  // й відкриває хаб. Це той самий шлях, яким стартує справжній браузер.
  await load('main.js');
  await wait(1200);
  ok('main.js виконав boot без винятків', true);
  ok('хаб відкрито після старту',
    window.document.getElementById('hub-screen').classList.contains('active'));

  core.renderProfileChip();
  const chip = window.document.getElementById('profile-chip');
  ok('чип профілю відрендерено', chip.innerHTML.includes('Тестовий'));
  ok('гість позначений у чипі', chip.classList.contains('guest') && /Гість/.test(chip.textContent),
    chip.textContent.replace(/\s+/g, ' ').trim().slice(0, 40));

  section('Екран: Щоденний виклик');
  core.show('daily-screen');
  await wait(700);
  const dCanvas = window.document.getElementById('daily-canvas');
  ok('екран активний', window.document.getElementById('daily-screen').classList.contains('active'));
  ok('полотно отримало розмір', dCanvas.width > 0, `${dCanvas.width}px`);
  ok('на полотні щось намальовано', dCanvas._ctx.calls > 100, `${dCanvas._ctx.calls} викликів`);
  const rolls = window.document.getElementById('d-rolls').children;
  ok('черга з 10 кидків', rolls.length === 10);
  ok('перший кидок активний', rolls[0].className.includes('current'));
  ok('ціль показана', +window.document.getElementById('d-target').textContent > 0,
    window.document.getElementById('d-target').textContent + ' клітинок');
  ok('відлік іде', /\d\d:\d\d:\d\d/.test(window.document.getElementById('daily-countdown').textContent),
    window.document.getElementById('daily-countdown').textContent);

  // Ставимо прямокутник через симуляцію наведення й кліку.
  const fireMouse = (el, type, x, y) => {
    const ev = new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
    el.dispatchEvent(ev);
  };
  // Ближче до центру поля: прямокутник, що не зачепив жодної клітинки
  // силуету, тепер відхиляється, а кут (3,3) потрапляє у фігуру не щодня.
  fireMouse(dCanvas, 'mousemove', 240, 240);
  await wait(30);
  fireMouse(dCanvas, 'click', 240, 240);
  await wait(60);
  const covered = +window.document.getElementById('d-covered').textContent;
  const usedChip = window.document.querySelectorAll('#d-rolls .roll-chip.used').length;
  ok('прямокутник поставлено', usedChip === 1, `використано кидків: ${usedChip}`);
  ok('статистику оновлено', covered >= 0, `покрито ${covered}`);
  ok('розклад балів заповнено',
    window.document.getElementById('d-score-lines').children.length > 1);

  window.document.getElementById('d-rotate').click();
  await wait(30);
  ok('поворот не ламає рендер', true);

  window.document.getElementById('d-undo').click();
  await wait(60);
  ok('скасування повертає кидок',
    window.document.querySelectorAll('#d-rolls .roll-chip.used').length === 0);

  // Заповнюємо все й надсилаємо.
  for (let i = 0; i < 10; i++) {
    fireMouse(dCanvas, 'mousemove', 60 + (i % 4) * 90, 60 + Math.floor(i / 4) * 90);
    await wait(12);
    fireMouse(dCanvas, 'click', 60 + (i % 4) * 90, 60 + Math.floor(i / 4) * 90);
    await wait(12);
  }

  section('Ворота рейтингу: гість → акаунт → повтор дії');
  // Гість натискає "Надіслати". Сервер відповідає 401, core має підняти
  // вікно входу, а після реєстрації — САМ повторити початковий запит.
  window.document.getElementById('d-submit').click();
  await wait(700);
  const modalBack = window.document.getElementById('modal-back');
  const modalBox = window.document.getElementById('modal-box');
  ok('вікно входу піднялося саме', modalBack.classList.contains('show'));
  ok('видно причину', /акаунт/i.test(modalBox.textContent), 
    (modalBox.querySelector('.auth-note')?.textContent || '').trim().slice(0, 60));
  ok('є обидві вкладки', !!modalBox.querySelector('#at-login') && !!modalBox.querySelector('#at-register'));
  ok('результат ще НЕ зараховано',
    !/Зараховано/.test(window.document.getElementById('d-status').textContent));

  modalBox.querySelector('#at-register').click();
  await wait(60);
  ok('вкладка реєстрації активна', modalBox.querySelector('#at-register').classList.contains('active'));
  // Примітка про перенесення прогресу показується лише коли є що
  // переносити; свіжий гість її не бачить — і це правильно.
  ok('форма реєстрації повна',
    !!modalBox.querySelector('#au-email') && !!modalBox.querySelector('#au-password')
    && !!modalBox.querySelector('#au-name'));

  // Живий вимірювач надійності пароля.
  const pwField = modalBox.querySelector('#au-password');
  pwField.value = 'abc';
  pwField.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait(40);
  const weakWidth = modalBox.querySelector('.pw-meter-fill')?.style.width || '0%';
  pwField.value = 'Nadiyny7Parol!Dovhy';
  pwField.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait(40);
  const strongWidth = modalBox.querySelector('.pw-meter-fill')?.style.width || '0%';
  ok('вимірювач пароля реагує', parseInt(strongWidth) > parseInt(weakWidth),
    `${weakWidth} → ${strongWidth}`);

  const testEmail = `client.${Date.now().toString(36)}@example.com`;
  modalBox.querySelector('#au-email').value = testEmail;
  modalBox.querySelector('#au-submit').click();
  await wait(1600);

  ok('вікно закрилося після реєстрації', !modalBack.classList.contains('show'));
  ok('гравець більше не гість', core.state.profile?.isGuest === false, core.state.profile?.email);
  ok('чип показує рейтинг',
    !window.document.getElementById('profile-chip').classList.contains('guest'));

  const status = window.document.getElementById('d-status').textContent;
  ok('початкову дію повторено автоматично', /Зараховано|слабша/.test(status), status);
  ok('таблиця лідерів заповнилась',
    window.document.getElementById('d-leaderboard').children.length > 0);
  ok('гостьовий токен прибрано з localStorage',
    !window.localStorage.getItem('plosha.token'));

  section('Екран: Клани');
  core.show('clans-screen');
  await wait(600);
  const mine = window.document.getElementById('clan-mine');
  ok('панель клану відрендерена', mine.innerHTML.length > 50);
  ok('показано форму створення (гравець без клану)', /Створити|створ/i.test(mine.textContent));

  // Створюємо клан через реальну форму.
  const nameInput = mine.querySelector('input[id*="name"], input[type="text"]');
  const tagInput = mine.querySelector('input[id*="tag"]');
  if (nameInput && tagInput) {
    nameInput.value = 'Клан з тесту';
    // Теги ніколи не звільняються, а JD10–JD99 давало лише 90 варіантів:
    // на спільній базі набір починав падати після кількох десятків
    // запусків. Пʼять символів дають ~1,7 млн, чого досить надовго.
    tagInput.value = 'Z' + Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X');
    const createBtn = [...mine.querySelectorAll('button')].find((b) => /створ/i.test(b.textContent));
    if (createBtn) {
      createBtn.click();
      await wait(900);
    }
  }
  ok('клан створено через UI', !!core.state.profile?.clan,
    core.state.profile?.clan ? `[${core.state.profile.clan.tag}] ${core.state.profile.clan.name}` : 'клану немає');
  ok('ім\'я гравця не змінилось після створення клану',
    core.state.profile?.name === 'Тестовий гравець', core.state.profile?.name);

  section('Екран: Pixel Art Battle');
  core.show('battle-screen');
  await wait(1000);
  const bCanvas = window.document.getElementById('battle-canvas');
  const tCanvas = window.document.getElementById('battle-target');
  ok('блок гри видимий (клан є)',
    !window.document.getElementById('battle-play').classList.contains('hidden'));
  ok('полотно клану має розмір', bCanvas.width > 0, `${bCanvas.width}px`);
  ok('оригінал намальовано', tCanvas._ctx.calls > 50, `${tCanvas._ctx.calls} викликів`);
  const swatches = window.document.getElementById('battle-palette').children;
  ok('палітру відрендерено', swatches.length > 0, `${swatches.length} кольорів`);
  ok('відлік події іде',
    /\d\d:\d\d:\d\d/.test(window.document.getElementById('battle-countdown').textContent),
    window.document.getElementById('battle-countdown').textContent);

  swatches[1] && swatches[1].click();
  await wait(30);
  window.document.getElementById('b-roll').click();
  await wait(900);
  const die1 = window.document.getElementById('b-die1').textContent;
  ok('кубики кинуто', /[1-6]/.test(die1), `випало ${die1}×${window.document.getElementById('b-die2').textContent}`);

  fireMouse(bCanvas, 'mousemove', 120, 120);
  await wait(40);
  fireMouse(bCanvas, 'click', 120, 120);
  await wait(900);
  const acc = window.document.getElementById('b-accuracy').textContent;
  ok('мазок застосовано, точність оновилась', acc.includes('%'), `точність ${acc}`);
  ok('список учасників заповнено',
    window.document.getElementById('battle-contributors').children.length > 0);
  ok('таблиця кланів заповнена',
    window.document.getElementById('battle-standings').children.length > 0);

  section('Екран: Таймлапс');
  window.document.getElementById('b-timelapse-btn').click();
  await wait(900);
  ok('екран таймлапсу відкрито',
    window.document.getElementById('timelapse-screen').classList.contains('active'));
  const tlCanvas = window.document.getElementById('tl-canvas');
  ok('полотно таймлапсу має розмір', tlCanvas.width > 0, `${tlCanvas.width}px`);
  ok('статистику заповнено', +window.document.getElementById('tl-strokes').textContent > 0,
    window.document.getElementById('tl-strokes').textContent + ' мазків');
  window.document.getElementById('tl-play').click();
  await wait(500);
  ok('відтворення не падає', true);

  section('Експорт таймлапсу у відео');
  const expBtn = window.document.getElementById('tl-export');
  const expStatus = window.document.getElementById('tl-export-status');
  const expBar = window.document.getElementById('tl-export-bar');
  ok('кнопка експорту активна', expBtn && !expBtn.disabled);

  // Найкоротший варіант, щоб тест не тривав пів хвилини: 10 с побудови
  // + 1.6 титрів + 2.6 фіналу ≈ 14 с реального часу.
  window.document.getElementById('tl-export-dur').value = '10';
  window.document.getElementById('tl-export-res').value = '720';
  expBtn.click();
  await wait(400);
  ok('запис почався', /Запис|Титри|Малюємо/i.test(expStatus.textContent), expStatus.textContent.trim());
  ok('кнопки заблоковані під час запису', expBtn.disabled);
  ok('є індикатор запису', !!expStatus.querySelector('.rec-dot'));

  // Чекаємо завершення: періодично перевіряємо статус.
  let waited = 400;
  while (waited < 26000 && expBtn.disabled) {
    await wait(500);
    waited += 500;
  }
  ok('запис завершився', !expBtn.disabled, `${(waited / 1000).toFixed(1)} с`);
  ok('пройдено всі фази', recorderLog.includes('start') && recorderLog.includes('stop'),
    recorderLog.join(' → '));
  ok('прогрес дійшов до кінця', parseInt(expBar.style.width) >= 99, expBar.style.width);
  ok('статус повідомляє про готовність', /Готово/i.test(expStatus.textContent),
    expStatus.textContent.trim().slice(0, 60));

  const vid = downloads[downloads.length - 1];
  ok('файл створено', vid && vid.size > 0, vid ? `${vid.size} Б, ${vid.type}` : 'немає');
  ok("ім'я файлу осмислене", vid && /^plosha-.+\.(webm|mp4)$/.test(vid.name || ''), vid?.name);

  section('Експорт одного кадру');
  const framesBefore = downloads.length;
  window.document.getElementById('tl-export-frame').click();
  await wait(900);
  ok('кадр збережено', downloads.length > framesBefore,
    downloads[downloads.length - 1]?.name);
  ok('кадр у форматі PNG', /\.png$/.test(downloads[downloads.length - 1]?.name || ''),
    downloads[downloads.length - 1]?.name);

  section('Екран рейтингу і ліг');
  core.show('rating-screen');
  await wait(1400);
  ok('екран рейтингу активний',
    window.document.getElementById('rating-screen').classList.contains('active'));
  const leagueCard = window.document.getElementById('league-card');
  ok('картку ліги відрендерено', leagueCard.innerHTML.length > 100);
  ok('видно назву ліги', /Бронза|Срібло|Золото/.test(leagueCard.textContent),
    leagueCard.querySelector('.league-name')?.textContent);
  ok('шкала з восьми ліг',
    window.document.getElementById('league-ladder').children.length === 8);
  ok('таблиця нарахування показана',
    window.document.getElementById('rp-table').children.length === 6);
  ok('джерела очок показані',
    window.document.getElementById('rp-sources').children.length === 3);
  ok('відлік до підвищення іде',
    /\d\d:\d\d:\d\d/.test(window.document.getElementById('rating-countdown').textContent),
    window.document.getElementById('rating-countdown').textContent);

  const scopes = window.document.getElementById('rating-scopes');
  ok('три вкладки таблиць', scopes.children.length === 3);
  scopes.querySelector('[data-scope="friends"]').click();
  await wait(800);
  ok('вкладка друзів активна',
    scopes.querySelector('[data-scope="friends"]').classList.contains('active'));
  ok('показано код друга',
    !!window.document.querySelector('#rating-scope-controls .friend-code'),
    window.document.querySelector('#rating-scope-controls .friend-code')?.textContent);
  scopes.querySelector('[data-scope="country"]').click();
  await wait(800);
  ok('зʼявився вибір країни', !!window.document.getElementById('rating-country'));
  scopes.querySelector('[data-scope="world"]').click();
  await wait(800);
  ok('світова таблиця повернулась',
    window.document.getElementById('rating-table').children.length > 0);

  section('Акаунт: панель і вихід');
  window.document.getElementById('profile-chip').click();
  await wait(700);
  const accBox = window.document.getElementById('modal-box');
  ok('панель акаунта відкрилась',
    window.document.getElementById('modal-back').classList.contains('show'));
  ok('видно пошту', accBox.textContent.includes(testEmail), testEmail);
  ok('видно рейтинг і стрік', /Рейтинг/i.test(accBox.textContent));
  const logoutBtn = accBox.querySelector('#ac-logout');
  ok('є кнопка виходу', !!logoutBtn);
  if (logoutBtn) {
    logoutBtn.click();
    await wait(1200);
    ok('після виходу знову гість', core.state.profile?.isGuest === true);
    ok('чип знову гостьовий',
      window.document.getElementById('profile-chip').classList.contains('guest'));
    // Головне у виході: імʼя акаунта не має пережити його. Раніше клієнт
    // ніс старе імʼя в заголовку X-Player-Name, і сервер видавав гостя
    // з тим самим імʼям — у шапці все виглядало так, ніби виходу не було.
    ok('імʼя акаунта не перейшло на гостя',
      core.state.profile?.name !== 'Тестовий гравець', core.state.profile?.name);
    ok('чип пропонує увійти',
      !!window.document.querySelector('#profile-chip .pc-signin'));
    ok('імʼя не лишилось у localStorage',
      window.localStorage.getItem('plosha.name') !== 'Тестовий гравець',
      String(window.localStorage.getItem('plosha.name')));
  }

  section('Екран: PvP');
  core.show('menu-screen');
  await wait(200);
  ok('меню PvP активне', window.document.getElementById('menu-screen').classList.contains('active'));
  // Ми сюди потрапляємо вже після виходу, тож у полі має бути імʼя
  // НОВОГО гостя — те саме, що в профілі. Раніше тут стояла перевірка
  // на імʼя вилогіненого акаунта, тобто тест закріплював баг.
  ok('ім\'я підставлено з профілю',
    window.document.getElementById('mp-name').value === core.state.profile?.name,
    `${window.document.getElementById('mp-name').value} / ${core.state.profile?.name}`);

  const botTab = window.document.querySelector('[data-pvptab="bot"]');
  botTab.click();
  await wait(60);
  ok('перемикання вкладок працює',
    window.document.getElementById('tab-bot').style.display !== 'none');

  window.document.getElementById('bot-rounds').value = '3';
  window.document.getElementById('btn-start-bot').click();
  await wait(1800);
  const gameActive = window.document.getElementById('game-screen').classList.contains('active');
  ok('гра з ботом стартувала', gameActive);
  if (gameActive) {
    const gCanvas = window.document.getElementById('grid-canvas');
    ok('поле PvP намальовано', gCanvas._ctx.calls > 100, `${gCanvas._ctx.calls} викликів`);
    ok('табло заповнене', window.document.getElementById('scoreboard').children.length === 2);
    window.document.getElementById('btn-roll').click();
    await wait(700);
    ok('кубики PvP кинуто', /[1-6]/.test(window.document.getElementById('die1').textContent),
      window.document.getElementById('die1').textContent + '×' + window.document.getElementById('die2').textContent);
  }

  section('Інтернаціоналізація');
  const langSel = window.document.getElementById('lang-select');
  ok('перемикач мов заповнено', langSel && langSel.options.length >= 2,
    langSel ? [...langSel.options].map((o) => o.value).join(', ') : 'немає');
  ok('початкова мова українська', langSel?.value === 'uk', langSel?.value);
  const dailyTitleEl = window.document.querySelector('[data-i18n="ui.daily.title"]');
  ok('статичний підпис перекладено', dailyTitleEl?.textContent === 'Щоденний виклик',
    dailyTitleEl?.textContent);

  langSel.value = 'en';
  langSel.dispatchEvent(new window.Event('change'));
  await wait(1200);
  ok('мова перемкнулась на англійську',
    dailyTitleEl?.textContent === 'Daily Challenge', dailyTitleEl?.textContent);
  ok('атрибут lang документа оновлено', window.document.documentElement.lang === 'en',
    window.document.documentElement.lang);
  const hubDesc = window.document.querySelector('[data-i18n="hub.dailyDesc"]');
  ok('довгий опис теж перекладено', /Every player/.test(hubDesc?.textContent || ''),
    (hubDesc?.textContent || '').slice(0, 40));

  langSel.value = 'uk';
  langSel.dispatchEvent(new window.Event('change'));
  await wait(1200);
  ok('мова повертається назад', dailyTitleEl?.textContent === 'Щоденний виклик');


  section('Хаб');
  core.show('hub-screen');
  await wait(1400);
  ok('картку щоденного виклику заповнено',
    !/Завантаження/.test(window.document.getElementById('hub-daily-foot').textContent),
    window.document.getElementById('hub-daily-foot').textContent.trim().slice(0, 70));
  ok('картку battle заповнено',
    !/Завантаження/.test(window.document.getElementById('hub-battle-foot').textContent),
    window.document.getElementById('hub-battle-foot').textContent.trim().slice(0, 70));
  ok('картку клану заповнено',
    window.document.getElementById('hub-clan-foot').textContent.length > 0,
    window.document.getElementById('hub-clan-foot').textContent.trim().slice(0, 50));
  // На цей момент гравець уже вийшов із акаунта, тож картка рейтингу
  // має чесно сказати, що рейтинг ведеться лише для акаунтів.
  ok('картка рейтингу враховує гостьовий стан',
    /акаунт/i.test(window.document.getElementById('hub-rating-foot').textContent),
    window.document.getElementById('hub-rating-foot').textContent.trim().slice(0, 45));

  section('Помилки під час прогону');
  const real = errors.filter((e) => !/Could not parse CSS|Error: Not implemented/.test(e));
  ok('консоль без помилок', real.length === 0, real.slice(0, 3).join(' | ') || 'чисто');

  for (const k of Object.keys(saved)) if (saved[k] !== undefined) g[k] = saved[k];

  console.log(`\n${'─'.repeat(56)}`);
  console.log(`\x1b[1mПідсумок клієнта:\x1b[0m ${pass} пройдено, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('\n❌ Критична помилка:', err);
  process.exit(1);
});
