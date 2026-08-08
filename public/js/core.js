/**
 * Ядро клієнта: стан, мережа, навігація, спільний рендер полотна.
 * Усі екрани будуються поверх цього модуля.
 */

// ══════════════════════════════════════════════════════════════
// СТАН
// ══════════════════════════════════════════════════════════════
import { t, currentLang } from './i18n.js';

export const state = {
  // Гостьовий токен. Для справжніх акаунтів доступ іде через httpOnly-куку,
  // яку JS навмисно не бачить, — тому тут лишається null.
  token: localStorage.getItem('plosha.token') || null,
  profile: null,
  account: null,
  ws: null,
  wsReady: false,
  screen: 'hub',
};

export const COLORS = ['#e94560', '#00c2a8', '#f5a623', '#a78bfa', '#34d399', '#fb923c'];

// ══════════════════════════════════════════════════════════════
// МЕРЕЖА (REST)
// ══════════════════════════════════════════════════════════════
/**
 * Обробник, який відкриває вікно входу, коли сервер вимагає акаунт.
 * Реєструється модулем auth.js — так core не залежить від UI входу.
 */
let authRequiredHandler = null;

export function setAuthRequiredHandler(fn) {
  authRequiredHandler = fn;
}

async function rawRequest(method, url, body) {
  const headers = { 'Content-Type': 'application/json' };
  // Кука сесії йде автоматично (same-origin). Гостьовий токен — заголовком.
  if (state.token) headers['X-Player-Token'] = state.token;
  if (state.profile?.name) headers['X-Player-Name'] = encodeURIComponent(state.profile.name);

  const res = await fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    body: body ? JSON.stringify(body) : undefined,
  });

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(t('core.badResponse', { status: res.status }));
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || t('core.errorStatus', { status: res.status }));
    err.status = res.status;
    err.code = data.code;
    err.payload = data;
    throw err;
  }
  return data;
}

/**
 * Запит із автоматичним підйомом вікна входу.
 *
 * Якщо сервер відповів 401/account_required, показуємо вхід і, коли гравець
 * увійшов, повторюємо запит один раз. Завдяки цьому екрани режимів не
 * знають про авторизацію взагалі — вони просто роблять свою дію.
 */
async function request(method, url, body) {
  try {
    return await rawRequest(method, url, body);
  } catch (err) {
    const needsAccount = err.status === 401 && err.code === 'account_required';
    if (!needsAccount || !authRequiredHandler) throw err;

    const signedIn = await authRequiredHandler(err.message);
    if (!signedIn) throw err;
    return rawRequest(method, url, body);
  }
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body) => request('POST', url, body),
  // Без авто-входу: потрібно самим ендпоінтам авторизації.
  rawPost: (url, body) => rawRequest('POST', url, body),
  rawGet: (url) => rawRequest('GET', url),
};

/**
 * Відновлює сесію на старті. Якщо жива кука — заходимо як власник акаунта,
 * інакше отримуємо (або створюємо) гостьовий профіль.
 */
export async function initSession(name) {
  const data = await rawRequest('POST', '/api/session', { name });
  applySession(data);
  return data.profile;
}

/** Єдина точка застосування відповіді про сесію — щоб стан не розʼїхався. */
export function applySession(data) {
  if (!data) return null;
  state.profile = data.profile || state.profile;
  state.account = data.account || null;
  if (data.token) {
    state.token = data.token;
    localStorage.setItem('plosha.token', data.token);
  } else if (state.account) {
    // Гість став власником акаунта — гостьовий токен більше не діє.
    state.token = null;
    localStorage.removeItem('plosha.token');
  }
  if (state.profile?.name) localStorage.setItem('plosha.name', state.profile.name);
  renderProfileChip();
  return state.profile;
}

/**
 * Повне забуття поточного гравця.
 *
 * Викликається ПЕРЕД зверненням до /api/session при виході. Без цього
 * наступний же запит понесе заголовок X-Player-Name зі старим імʼям, і
 * сервер видасть новому гостю профіль, названий іменем щойно вилогіненого
 * акаунта, — саме тому після виходу в шапці лишалося старе імʼя.
 * Куку сесії вбиває сервер; це чистка нашого боку.
 */
export function clearSession() {
  state.profile = null;
  state.account = null;
  state.token = null;
  localStorage.removeItem('plosha.token');
  localStorage.removeItem('plosha.name');
  renderProfileChip();
}

export async function refreshProfile() {
  const data = await api.get('/api/me');
  state.profile = data.profile;
  if (data.profile && !data.profile.isGuest && !state.account) {
    state.account = { email: data.profile.email };
  }
  renderProfileChip();
  return data.profile;
}

export function setProfile(profile) {
  if (!profile) return;
  state.profile = profile;
  renderProfileChip();
}

// ══════════════════════════════════════════════════════════════
// МЕРЕЖА (WebSocket)
// Один сокет на всю сторінку: PvP і трансляція Battle ділять його.
// ══════════════════════════════════════════════════════════════
const wsHandlers = new Set();

export function onSocketMessage(handler) {
  wsHandlers.add(handler);
  return () => wsHandlers.delete(handler);
}

export function connectSocket() {
  if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return state.ws;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsReady = true;
    setConnDot(true);
    wsHandlers.forEach((h) => h({ type: '_open' }));
  };
  ws.onclose = () => {
    state.wsReady = false;
    setConnDot(false);
    wsHandlers.forEach((h) => h({ type: '_close' }));
  };
  ws.onerror = () => setConnDot(false);
  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    wsHandlers.forEach((h) => h(msg));
  };
  return ws;
}

export function wsSend(obj) {
  if (state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function setConnDot(ok) {
  document.querySelectorAll('.conn-dot').forEach((d) => d.classList.toggle('off', !ok));
  document.querySelectorAll('[data-conn-label]').forEach((l) => {
    l.textContent = ok ? t('core.connected') : t('core.disconnected');
  });
}

// ══════════════════════════════════════════════════════════════
// НАВІГАЦІЯ
// ══════════════════════════════════════════════════════════════
const screenHooks = {};
const anyScreenHooks = new Set();

/** Реєструє колбек, який спрацює при кожному відкритті конкретного екрана. */
export function onScreen(id, fn) {
  screenHooks[id] = fn;
}

/**
 * Колбек на будь-яке перемикання екрана.
 * Потрібен наскрізним речам, які не належать жодному режиму, — як-от
 * облік залученості для пропозиції встановити застосунок. Без нього
 * довелося б обгортати чужі хуки й знати про їхній порядок.
 */
export function onAnyScreen(fn) {
  anyScreenHooks.add(fn);
  return () => anyScreenHooks.delete(fn);
}

export function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  state.screen = id;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (screenHooks[id]) {
    Promise.resolve(screenHooks[id]()).catch((err) => {
      console.error(`[screen:${id}]`, err);
      snack(err.message || t('common.error'), 'bad');
    });
  }
  anyScreenHooks.forEach((fn) => {
    try {
      fn(id);
    } catch (err) {
      console.error('[screen:any]', err);
    }
  });
}

// ══════════════════════════════════════════════════════════════
// ПОВІДОМЛЕННЯ
// ══════════════════════════════════════════════════════════════
let toastTimer = null;

export function toast(icon, title, desc, accent) {
  const el = document.getElementById('toast');
  document.getElementById('toast-icon').textContent = icon;
  document.getElementById('toast-title').textContent = title;
  document.getElementById('toast-desc').textContent = desc || '';
  el.style.borderColor = accent || 'var(--border)';
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

let snackTimer = null;

export function snack(text, kind) {
  const el = document.getElementById('snack');
  el.textContent = text;
  el.className = `snack show${kind ? ` ${kind}` : ''}`;
  if (snackTimer) clearTimeout(snackTimer);
  snackTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

export function modal(html, onMount) {
  const back = document.getElementById('modal-back');
  const box = document.getElementById('modal-box');
  box.innerHTML = html;
  back.classList.add('show');
  if (onMount) onMount(box);
  return () => back.classList.remove('show');
}

export function closeModal() {
  document.getElementById('modal-back').classList.remove('show');
}

// ══════════════════════════════════════════════════════════════
// ЗНАЧОК КЛАНУ
//
// Обличчя клану — аватарка, і саме вона стоїть скрізь, де клан
// зустрічається гравцеві: у шапці, на хабі, у таблицях, у титрах
// відео. Емодзі лишається в даних, але як заготовка під реакції,
// а не як розпізнавальний знак.
//
// Живе тут, бо core імпортують усі інші екрани, — інакше та сама
// розмітка розповзлася б шістьма копіями й почала розходитись.
// ══════════════════════════════════════════════════════════════

/**
 * Той самий детермінований відтінок, що й на сервері (FNV-1a по тегу).
 *
 * Дублюється свідомо: значок мусить малюватись навіть тоді, коли
 * відповідь прийшла зі старого кешу сервісворкера і поля `avatar`
 * в ній ще немає. Клан ніколи не лишається без обличчя.
 */
export function clanAccent(tag) {
  let h = 2166136261;
  const s = String(tag || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hsl(${Math.abs(h) % 360} 58% 46%)`;
}

/** Колір потрапляє в атрибут style, тому пускаємо лише впізнані форми. */
function safeColor(v, fallback) {
  const s = String(v || '');
  return /^#[0-9a-f]{3,8}$/i.test(s) || /^hsl\([\d\s.%]+\)$/i.test(s) ? s : fallback;
}

/**
 * Зводить будь-яке подання клану до полів значка.
 *
 * Приймає і повний обʼєкт клану, і плаский рядок таблиці
 * (`{ tag: row.clanTag, avatar: row.clanAvatar }`) — на різних
 * ендпоінтах клан приходить по-різному.
 */
export function clanAvatarData(clan) {
  const a = clan?.avatar || {};
  const color = safeColor(a.color || clan?.color, '#7c5cbf');
  return {
    url: a.url || null,
    tag: String(clan?.tag || ''),
    initials: String(a.initials || clan?.tag || '??'),
    color,
    accent: safeColor(a.accent, clanAccent(clan?.tag)),
  };
}

/**
 * Поріг «дрібного» розміру.
 *
 * Нижче нього дві літери на боці 18 px дають шрифт у 6 px — кашу.
 * Тому дрібний значок показує одну літеру крупно, а в завантаженої
 * картинки бере рамку кольору клану: на такому боці фотографія
 * нечитабельна, і саме колір лишається тим, що впізнається.
 */
const AVATAR_XS_MAX = 26;

/**
 * Розмітка значка: завантажена картинка або детермінована заглушка.
 * Той самий вигляд, що й на екрані кланів.
 */
export function clanAvatarHtml(clan, size = 22) {
  const a = clanAvatarData(clan);
  const xs = size < AVATAR_XS_MAX;
  const cls = `clan-avatar${xs ? ' clan-avatar-xs' : ''}`;
  const box = `width:${size}px;height:${size}px`;
  const alt = escapeAttr(a.tag);

  if (a.url) {
    // Рамка кольором клану лишає впізнаваність там, де сама картинка
    // вже нічого не каже.
    const ring = xs ? `;border-color:${escapeAttr(a.color)}` : '';
    return `<img class="${cls}" style="${box}${ring}" src="${escapeAttr(a.url)}" alt="${alt}" loading="lazy">`;
  }

  const initials = xs ? a.initials.slice(0, 1) : a.initials.slice(0, 2);
  const font = Math.round(size * (xs ? 0.5 : 0.36));
  return `<span class="${cls} clan-avatar-fb" style="${box};font-size:${font}px;`
    + `background:linear-gradient(135deg, ${escapeAttr(a.color)}, ${escapeAttr(a.accent)})"`
    + ` title="${alt}">${escapeHtml(initials)}</span>`;
}

/**
 * Значок разом із підписом в одному рядку.
 *
 * `label` — уже готовий HTML (тег, назва), бо кожен виклик оформлює
 * його по-своєму. `tint` фарбує підпис кольором клану; колір беремо
 * з нормалізованих даних, тому в атрибут він потрапляє перевіреним.
 */
export function clanMarkHtml(clan, { size = 22, label = '', className = '', tint = false } = {}) {
  const style = tint ? ` style="color:${escapeAttr(clanAvatarData(clan).color)}"` : '';
  return `<span class="clan-mark${className ? ` ${className}` : ''}"${style}>`
    + `${clanAvatarHtml(clan, size)}${label ? `<span class="clan-mark-text">${label}</span>` : ''}`
    + '</span>';
}

// ══════════════════════════════════════════════════════════════
// ПРОФІЛЬ У ШАПЦІ
// ══════════════════════════════════════════════════════════════
/** Викликається модулем auth.js, щоб чип відкривав саме його вікна. */
let profileChipHandler = null;

export function setProfileChipHandler(fn) {
  profileChipHandler = fn;
}

export function renderProfileChip() {
  const el = document.getElementById('profile-chip');
  if (!el) return;

  // Профілю ще (або вже) немає — між виходом і видачею нового гостьового.
  // Показувати в цю мить старе імʼя не можна: саме воно й створювало
  // враження, що вихід не спрацював.
  if (!state.profile) {
    el.classList.add('guest');
    el.innerHTML = `<button type="button" class="pc-signin pc-signin-btn">${t('nav.signIn')}</button>`;
    el.onclick = () => { if (profileChipHandler) profileChipHandler(); };
    return;
  }

  const p = state.profile;
  // Чип вузький, тож клан тут — значок і тег: аватарка впізнається
  // швидше за текст, а тег лишає його однозначним.
  const clan = p.clan
    ? clanMarkHtml(p.clan, {
        size: 18,
        className: 'pc-clan',
        label: escapeHtml(p.clan.tag),
        tint: true,
      })
    : '';
  const streak = p.dailyStreak > 0 ? ` · 🔥 ${p.dailyStreak}` : '';

  // Гість має бачити, що його результати не йдуть у рейтинг, — інакше
  // він дізнається про це лише коли надіслати не вдасться.
  if (p.isGuest) {
    el.classList.add('guest');
    el.innerHTML = `
      <div>
        <div class="pc-name">${escapeHtml(p.name)}</div>
        <div class="pc-meta">${t('nav.guestNoRating')}</div>
      </div>
      <button type="button" class="pc-signin pc-signin-btn">${t('nav.signIn')}</button>
    `;
  } else {
    el.classList.remove('guest');
    el.innerHTML = `
      <div>
        <div class="pc-name">${escapeHtml(p.name)}</div>
        <div class="pc-meta">${t('nav.ratingLabel')}${streak}</div>
      </div>
      ${clan}
      <span class="pc-rating">${p.rating}</span>
    `;
  }

  // Обробник ставить auth.js: гостю показуємо вхід, власнику — акаунт.
  el.onclick = () => { if (profileChipHandler) profileChipHandler(); };
}


const COSMETICS = {
  'banner-gold': { icon: '🏆', name: 'Золотий банер' },
  'emblem-silver': { icon: '🥈', name: 'Срібна емблема' },
  'frame-bronze': { icon: '🥉', name: 'Бронзова рамка' },
};
export function cosmeticIcon(id) { return COSMETICS[id]?.icon || '🎖️'; }
export function cosmeticName(id) { return COSMETICS[id]?.name || id; }

// ══════════════════════════════════════════════════════════════
// ПОЛОТНО
// Спільна обгортка над canvas: підбір розміру клітинки під контейнер,
// переведення координат і події миші/дотику. Кожен режим лише
// передає власну функцію малювання.
// ══════════════════════════════════════════════════════════════
export class PixelCanvas {
  constructor(canvasEl, opts = {}) {
    this.el = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.size = opts.size || 16;
    this.gap = opts.gap ?? 1;
    this.minCell = opts.minCell ?? 7;
    this.maxCell = opts.maxCell ?? 30;
    this.cell = 20;
    this._drawFn = null;
    this._hover = null;
    this._pick = null;
    this._leave = null;
    this.hoverRC = null;

    this._bind();
  }

  setSize(size) {
    this.size = size;
    this.fit();
  }

  /** Підбирає розмір клітинки під ширину контейнера. */
  fit() {
    const parent = this.el.parentElement;
    const availW = Math.max(120, (parent?.clientWidth || window.innerWidth) - 20);
    const availH = Math.max(160, window.innerHeight - 240);
    const byW = Math.floor((availW - (this.size - 1) * this.gap) / this.size);
    const byH = Math.floor((availH - (this.size - 1) * this.gap) / this.size);
    this.cell = Math.max(this.minCell, Math.min(this.maxCell, Math.min(byW, byH)));
    const px = this.size * this.cell + (this.size - 1) * this.gap;

    // Ретина: малюємо у devicePixelRatio, показуємо в CSS-пікселях.
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.el.width = px * dpr;
    this.el.height = px * dpr;
    this.el.style.width = `${px}px`;
    this.el.style.height = `${px}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  xy(r, c) {
    const s = this.cell + this.gap;
    return { x: c * s, y: r * s, s: this.cell };
  }

  rc(px, py) {
    const s = this.cell + this.gap;
    return { r: Math.floor(py / s), c: Math.floor(px / s) };
  }

  inside(r, c) {
    return r >= 0 && r < this.size && c >= 0 && c < this.size;
  }

  onHover(fn) { this._hover = fn; }
  onPick(fn) { this._pick = fn; }
  onLeave(fn) { this._leave = fn; }

  /** Реєструє функцію малювання: (ctx, canvasHelper) => void */
  setDraw(fn) { this._drawFn = fn; }

  draw() {
    if (!this._drawFn) return;
    const px = this.size * this.cell + (this.size - 1) * this.gap;
    this.ctx.clearRect(0, 0, px, px);
    this._drawFn(this.ctx, this);
  }

  /** Малює одну клітинку з легким об'ємом. */
  cellFill(r, c, color, opts = {}) {
    const { x, y, s } = this.xy(r, c);
    const ctx = this.ctx;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, s, s);
    if (opts.shade !== false && s >= 6) {
      ctx.fillStyle = 'rgba(0,0,0,.16)';
      ctx.fillRect(x, y + s - 2, s, 2);
      ctx.fillRect(x + s - 2, y, 2, s);
    }
  }

  cellOutline(r, c, color, width = 1.5) {
    const { x, y, s } = this.xy(r, c);
    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = width;
    this.ctx.strokeRect(x + width / 2, y + width / 2, s - width, s - width);
  }

  _bind() {
    const pos = (clientX, clientY) => {
      const box = this.el.getBoundingClientRect();
      return this.rc(clientX - box.left, clientY - box.top);
    };

    this.el.addEventListener('mousemove', (e) => {
      const { r, c } = pos(e.clientX, e.clientY);
      this.hoverRC = { r, c };
      if (this._hover) this._hover(r, c);
    });
    this.el.addEventListener('mouseleave', () => {
      this.hoverRC = null;
      if (this._leave) this._leave();
    });
    this.el.addEventListener('click', (e) => {
      const { r, c } = pos(e.clientX, e.clientY);
      if (this._pick) this._pick(r, c);
    });

    // Дотик: рухаємо превʼю пальцем, ставимо при відпусканні.
    this.el.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
        const t = e.touches[0];
        const { r, c } = pos(t.clientX, t.clientY);
        this.hoverRC = { r, c };
        if (this._hover) this._hover(r, c);
      },
      { passive: false }
    );
    this.el.addEventListener(
      'touchstart',
      (e) => {
        const t = e.touches[0];
        const { r, c } = pos(t.clientX, t.clientY);
        this.hoverRC = { r, c };
        if (this._hover) this._hover(r, c);
      },
      { passive: true }
    );
    this.el.addEventListener(
      'touchend',
      (e) => {
        e.preventDefault();
        if (this.hoverRC && this._pick) this._pick(this.hoverRC.r, this.hoverRC.c);
      },
      { passive: false }
    );
  }
}

// Перерахунок розмірів усіх активних полотен при зміні вікна.
const canvases = new Set();
export function registerCanvas(pc) {
  canvases.add(pc);
  return pc;
}
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => canvases.forEach((pc) => pc.fit()), 120);
});

// ══════════════════════════════════════════════════════════════
// ХЕЛПЕРИ
// ══════════════════════════════════════════════════════════════
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])
  );
}
export function escapeAttr(s) {
  return escapeHtml(s);
}

/** Скорочення одиниць часу мовозалежні, тому беруться зі словника. */
export function fmtDuration(ms) {
  if (ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const u = (key, fallback) => {
    const v = t(`core.unit.${key}`);
    return v === `core.unit.${key}` ? fallback : v;
  };
  if (h > 0) return `${h}${u('hour', 'г')} ${String(m).padStart(2, '0')}${u('minute', 'хв')}`;
  if (m > 0) return `${m}${u('minute', 'хв')} ${String(sec).padStart(2, '0')}${u('second', 'с')}`;
  return `${sec}${u('second', 'с')}`;
}

export function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

export function pct(v) {
  return `${Math.round((v || 0) * 100)}%`;
}

/** Плавний лічильник — числа приємніше сприймаються, коли не стрибають. */
export function animateNumber(el, to, duration = 550) {
  const from = Number(el.dataset.val || 0);
  if (from === to) {
    el.textContent = to;
    return;
  }
  const start = performance.now();
  el.dataset.val = to;
  function step(now) {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(from + (to - from) * eased);
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

export function hexA(hex, a) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${a})`;
}
