/**
 * АДМІН-ПАНЕЛЬ — вкладка «Метрики».
 *
 * Завантажує дані з /api/admin/metrics, малює дашборд і
 * оновлює його кожні 30 секунд, якщо прапорець auto увімкнено.
 * Опитування зупиняється, коли вкладку приховано або коли
 * користувач перемикається на іншу вкладку панелі.
 */

import { api, snack, escapeHtml, fmtBytes, fmtDuration } from './app.js';

// ═══════════════════════════════════════════════════════════════
// СТАН МОДУЛЯ
// ═══════════════════════════════════════════════════════════════

let refreshTimer = null;
// Останні успішно завантажені дані — щоб не затирати при помилці оновлення.
let lastGoodMetrics = null;

// ═══════════════════════════════════════════════════════════════
// ДОПОМІЖНІ ФУНКЦІЇ
// ═══════════════════════════════════════════════════════════════

/** Форматує число за українською локаллю з тонким пробілом як роздільником. */
function fmtNum(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '0';
  return new Intl.NumberFormat('uk').format(n);
}

/** Повертає рядок HH:MM:SS із UTC-міткою часу — для поля «Оновлено о…». */
function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Витягує день місяця з рядка дати 'YYYY-MM-DD'. */
function dayOfMonth(dateStr) {
  return String(parseInt(dateStr.slice(8, 10), 10));
}

/** Будує одну картку метрики. */
function card(label, value, sub = '', valueClass = '') {
  return `
    <div class="metric-card">
      <div class="metric-label">${label}</div>
      <div class="metric-value${valueClass ? ' ' + valueClass : ''}">${value}</div>
      ${sub ? `<div class="metric-sub">${sub}</div>` : ''}
    </div>`;
}

/** Будує рядок key–value для .kv-list. */
function kvRow(label, value) {
  return `<div class="kv-row"><span>${label}</span><b>${value}</b></div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: ГРАВЦІ
// ═══════════════════════════════════════════════════════════════

function renderUsers(u) {
  const withClanPct = u.total
    ? Math.round((u.withClan / u.total) * 100)
    : 0;
  const withCountryPct = u.total
    ? Math.round((u.withCountry / u.total) * 100)
    : 0;

  return `
    <div class="metric-section">Гравці</div>
    <div class="metric-grid">
      ${card('Усього профілів', fmtNum(u.total), `${fmtNum(u.accounts)} з акаунтом · ${fmtNum(u.guests)} гостей`)}
      ${card('Нових сьогодні', fmtNum(u.newToday), `за 7 днів: ${fmtNum(u.new7d)} · за 30 днів: ${fmtNum(u.new30d)}`)}
      ${card('З кланом', fmtNum(u.withClan), `${withClanPct}% від усіх профілів`)}
      ${card('З країною', fmtNum(u.withCountry), `${withCountryPct}% від усіх профілів`)}
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: АКТИВНІСТЬ
// ═══════════════════════════════════════════════════════════════

function renderActivity(a) {
  const o = a.online;
  // Детальний розклад присутності виносимо в .metric-sub картки «Онлайн».
  const onlineSub =
    `з акаунтом: ${fmtNum(o.accounts)} · гостей: ${fmtNum(o.guests)}<br>` +
    `з відкритою грою: ${fmtNum(o.withSocket)} · зʼєднань: ${fmtNum(o.sockets)}<br>` +
    `HTTP за ${fmtNum(o.windowMinutes)} хв: ${fmtNum(o.httpActive)}`;

  return `
    <div class="metric-section">Активність</div>
    <div class="metric-grid">
      ${card('Онлайн зараз', fmtNum(o.total), onlineSub, 'good')}
      ${card('DAU (добова)', fmtNum(a.dau), 'унікальні гравці щоденного виклику за 24 год')}
      ${card('WAU (тижнева)', fmtNum(a.wau), 'за останні 7 днів')}
      ${card('MAU (місячна)', fmtNum(a.mau), 'за останні 30 днів')}
      ${card('Активних сесій', fmtNum(a.sessions), 'відкритих записів у сховищі сесій')}
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: ЩОДЕННИЙ ВИКЛИК
// ═══════════════════════════════════════════════════════════════

function renderDaily(d) {
  // Графік участі за 14 діб. Масштабуємо висоту відносно максимуму вікна.
  const maxPlayers = Math.max(...d.history.map((h) => h.players), 1);

  const bars = d.history
    .map((h) => {
      // Висота від 2px (мін. видима) до 100px (100% контейнера).
      const heightPct = Math.max(2, Math.round((h.players / maxPlayers) * 100));
      const pendingClass = h.settled ? '' : ' pending';
      const tooltip = `${h.date}: ${fmtNum(h.players)} гравців, сер. ${fmtNum(h.avgScore)}`;
      return `<div class="chart-col">
        <div class="chart-bar${pendingClass}" style="height:${heightPct}%" title="${escapeHtml(tooltip)}"></div>
      </div>`;
    })
    .join('');

  const labels = d.history
    .map((h) => `<div class="chart-label">${dayOfMonth(h.date)}</div>`)
    .join('');

  // Частка тих, хто закрив силует майже повністю — без неї абсолютне
  // число нічого не каже: 12 із 15 і 12 із 900 — різні дні.
  const over90 = d.over90 ?? 0;
  const over90Pct = d.players ? Math.round((over90 / d.players) * 100) : 0;
  const over90Sub = d.players
    ? `${over90Pct}% гравців дня · ідеальних: ${fmtNum(d.perfect ?? 0)}`
    : 'ще немає результатів';

  const daySub = [
    `Дата: ${escapeHtml(d.dateKey)}`,
    d.custom ? '🎨 власна фігура' : '',
    d.players === 0 ? 'ще ніхто не зіграв' : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="metric-section">Щоденний виклик</div>
    <div class="metric-grid">
      ${card('Гравців сьогодні', fmtNum(d.players), daySub)}
      ${card('Середній бал', fmtNum(d.avgScore), `медіана: ${fmtNum(d.medianScore)}`)}
      ${card('Рекорд дня', fmtNum(d.topScore), d.topScore === 0 ? 'ще немає результатів' : 'найвищий бал сьогодні')}
      ${card('Понад 90%', fmtNum(over90), over90Sub, 'good')}
    </div>
    <div class="metric-card">
      <div class="metric-label">Участь за 14 днів</div>
      ${d.history.length === 0 ? '<div class="metric-sub">Немає даних</div>' : `
        <div class="chart">${bars}</div>
        <div class="chart-labels">${labels}</div>
      `}
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: КЛАНОВІ ПОДІЇ
// ═══════════════════════════════════════════════════════════════

/** Топ-3 найактивніших події: місце, імʼя, скільки розміщень і приросту. */
function contributorRows(list) {
  if (!list?.length) return '<div class="top-empty">Ще ніхто не малював</div>';
  const medals = ['🥇', '🥈', '🥉'];
  return list
    .map((c, i) => `
      <div class="top-row">
        <span class="top-rank">${medals[i] || `${i + 1}.`}</span>
        <span class="top-name">${escapeHtml(c.name)}</span>
        <span class="top-val">${fmtNum(c.placements)} <small>кроків</small> · +${fmtNum(c.gain)}</span>
      </div>`)
    .join('');
}

function renderBattle(b) {
  let eventsHtml = '';

  if (b.activeEvents.length === 0) {
    eventsHtml = '<div class="metric-card"><div class="metric-sub">Немає активних подій</div></div>';
  } else {
    eventsHtml = b.activeEvents
      .map((e) => {
        const timeLeft = e.endsAt > Date.now()
          ? `залишилось ${fmtDuration(e.endsAt - Date.now())}`
          : 'завершується';
        const customBadge = e.custom ? ' · 🎨 власна ціль' : '';
        return `
          <div class="metric-card">
            <div class="metric-label">Подія #${escapeHtml(String(e.id))} (${escapeHtml(String(e.periodId))})</div>
            <div class="metric-value">${fmtNum(e.clans)} кланів</div>
            <div class="metric-sub">
              Розмір: ${fmtNum(e.size)}×${fmtNum(e.size)} · ${escapeHtml(timeLeft)}${customBadge}
            </div>
            <div class="top-list">
              <div class="top-title">Найактивніші</div>
              ${contributorRows(e.topContributors)}
            </div>
          </div>`;
      })
      .join('');
  }

  return `
    <div class="metric-section">Кланові події</div>
    <div class="metric-grid">${eventsHtml}</div>
    <div class="metric-sub" style="margin:-6px 0 14px">
      Власних цілей збережено: ${fmtNum(b.customTargets)}
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: КЛАНИ
// ═══════════════════════════════════════════════════════════════

function renderClans(c) {
  const topRows = c.top.length === 0
    ? '<div class="metric-sub">Немає даних</div>'
    : c.top.map((clan) =>
        kvRow(
          `${escapeHtml(clan.emoji || '')} ${escapeHtml(clan.name)} <small style="color:var(--dim)">[${escapeHtml(clan.tag)}]</small>`,
          `${fmtNum(clan.rating)} RP · ${fmtNum(clan.members)} ч.`,
        ),
      ).join('');

  return `
    <div class="metric-section">Клани</div>
    <div class="metric-grid">
      ${card('Кланів', fmtNum(c.total))}
      ${card('Учасників', fmtNum(c.members), `середній розмір: ${c.avgSize}`)}
      ${card('Найбільший', fmtNum(c.largest), 'учасників у найбільшому клані')}
    </div>
    ${c.top.length > 0 ? `
      <div class="metric-label" style="margin-bottom:8px">Топ-5 кланів за рейтингом</div>
      <div class="kv-list">${topRows}</div>
    ` : ''}`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: ЛІГИ ТА СЕЗОН
// ═══════════════════════════════════════════════════════════════

function renderLeagues(leagues, season) {
  // Максимальна кількість гравців у лізі — для масштабування смуги.
  const maxCount = Math.max(...leagues.map((l) => l.count), 1);

  const rows = leagues.map((l) => {
    const fillPct = Math.round((l.count / maxCount) * 100);
    return `
      <div class="bar-row">
        <div class="bar-name">
          <span>${escapeHtml(l.icon || '')}</span>
          <span>${escapeHtml(l.name)}</span>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${fillPct}%"></div>
        </div>
        <div class="bar-value">${fmtNum(l.count)}</div>
      </div>`;
  }).join('');

  return `
    <div class="metric-section">Ліги та сезон</div>
    <div class="metric-grid">
      ${card('Сезон', escapeHtml(String(season.key)), 'поточний ключ сезону')}
      ${card('Загальний RP', fmtNum(season.totalRp), `середній: ${fmtNum(season.avgRp)} RP`)}
    </div>
    <div class="metric-card">
      <div class="metric-label" style="margin-bottom:10px">Розподіл за лігами</div>
      ${leagues.length === 0 ? '<div class="metric-sub">Немає даних</div>' : rows}
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// СЕКЦІЯ: СИСТЕМА
// ═══════════════════════════════════════════════════════════════

function renderSystem(s) {
  // loadAvg — масив із трьох чисел: 1, 5, 15 хвилин.
  const loadStr = Array.isArray(s.loadAvg)
    ? s.loadAvg.map(String).join(' / ')
    : '—';

  return `
    <div class="metric-section">Система</div>
    <div class="metric-card">
      <div class="kv-list">
        ${kvRow('Uptime', fmtDuration(s.uptimeMs))}
        ${kvRow('Node.js', escapeHtml(s.nodeVersion))}
        ${kvRow('Платформа', escapeHtml(s.platform))}
        ${kvRow('Памʼять (RSS)', `${fmtNum(s.memoryMb)} МБ`)}
        ${kvRow('Heap', `${fmtNum(s.heapMb)} МБ`)}
        ${kvRow('Розмір БД', fmtBytes(s.dbBytes))}
        ${kvRow('Load avg (1/5/15 хв)', escapeHtml(loadStr))}
      </div>
    </div>`;
}

// ═══════════════════════════════════════════════════════════════
// РЕНДЕР УСЬОГО ДАШБОРДУ
// ═══════════════════════════════════════════════════════════════

function renderAll(m) {
  return [
    renderUsers(m.users),
    renderActivity(m.activity),
    renderDaily(m.daily),
    renderBattle(m.battle),
    renderClans(m.clans),
    renderLeagues(m.leagues, m.season),
    renderSystem(m.system),
  ].join('\n');
}

// ═══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ ДАНИХ
// ═══════════════════════════════════════════════════════════════

async function loadMetrics({ isRefresh = false } = {}) {
  const body = document.getElementById('metrics-body');
  const updatedEl = document.getElementById('metrics-updated');

  // DOM може бути не змонтований, якщо вкладку ще не відкривали.
  if (!body) return;

  try {
    const { metrics } = await api('GET', '/api/admin/metrics');
    lastGoodMetrics = metrics;
    body.innerHTML = renderAll(metrics);
    if (updatedEl) {
      updatedEl.textContent = `Оновлено о ${fmtTime(metrics.generatedAt)}`;
      updatedEl.classList.remove('stale');
    }
  } catch (err) {
    if (isRefresh && lastGoodMetrics) {
      // При помилці оновлення не знищуємо старі дані — лише позначаємо їх
      // як застарілі, щоб адмін бачив, що цифри можуть бути неактуальними.
      if (updatedEl) {
        updatedEl.textContent = `Застарілі дані · помилка: ${escapeHtml(err.message)}`;
        updatedEl.classList.add('stale');
      }
      snack(`Помилка оновлення: ${err.message}`, 'bad');
    } else {
      // Перше завантаження не вдалося — показуємо повідомлення замість порожнього блоку.
      body.innerHTML = `<div class="metric-card"><div class="metric-sub" style="color:var(--mine)">
        Не вдалося завантажити метрики: ${escapeHtml(err.message)}
      </div></div>`;
      snack(`Помилка метрик: ${err.message}`, 'bad');
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// ТАЙМЕР АВТООНОВЛЕННЯ
// ═══════════════════════════════════════════════════════════════

const REFRESH_MS = 30000;

function scheduleRefresh() {
  // Не планувати, якщо прапорець auto вимкнено або вкладка прихована.
  const autoEl = document.getElementById('metrics-auto');
  if (!autoEl?.checked || document.hidden) return;

  // Безпечно замінюємо будь-який наявний таймер.
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    await loadMetrics({ isRefresh: true });
    // Після кожного оновлення плануємо наступне — так вийде ланцюжок
    // замість фіксованого інтервалу, що не накопичує затримок при повільній мережі.
    scheduleRefresh();
  }, REFRESH_MS);
}

// ═══════════════════════════════════════════════════════════════
// ПУБЛІЧНИЙ API МОДУЛЯ
// ═══════════════════════════════════════════════════════════════

/** Запускає завантаження та автооновлення метрик. Безпечно викликати повторно. */
export function initMetrics() {
  stopMetrics();
  loadMetrics().then(() => scheduleRefresh());

  // Кнопка «Оновити» — миттєве завантаження поза чергою таймера.
  const refreshBtn = document.getElementById('metrics-refresh');
  if (refreshBtn) {
    // Замінюємо обробник, щоб не накопичувати слухачів при повторних init.
    refreshBtn.onclick = async () => {
      stopMetrics();
      await loadMetrics({ isRefresh: !!lastGoodMetrics });
      scheduleRefresh();
    };
  }

  // Прапорець авто — вмикає/вимикає таймер одразу при зміні.
  const autoEl = document.getElementById('metrics-auto');
  if (autoEl) {
    autoEl.onchange = () => {
      if (autoEl.checked) {
        scheduleRefresh();
      } else {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    };
  }

  // Пауза при згортанні вкладки браузера.
  document.addEventListener('visibilitychange', _onVisibilityChange);
}

/** Зупиняє таймер і відʼєднує слухач видимості. Безпечно викликати повторно. */
export function stopMetrics() {
  clearTimeout(refreshTimer);
  refreshTimer = null;
  document.removeEventListener('visibilitychange', _onVisibilityChange);
}

function _onVisibilityChange() {
  if (document.hidden) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  } else {
    // Повертаємо оновлення, коли вкладку знову відкрили.
    scheduleRefresh();
  }
}
