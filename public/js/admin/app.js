/**
 * АДМІН-ПАНЕЛЬ — точка входу.
 *
 * Перевіряє доступ, перемикає вкладки й тримає живий лічильник онлайн.
 * Панель свідомо окрема сторінка, а не екран усередині гри: у неї інший
 * ритм оновлення, інша аудиторія й вона не має потрапляти в кеш
 * service worker разом з ігровою оболонкою.
 */

import { initMetrics, stopMetrics } from './metrics.js';
import { initPixelize } from './pixelize.js';

const ONLINE_POLL_MS = 15000;

// ══════════════════════════════════════════════════════════════
// МЕРЕЖА
// ══════════════════════════════════════════════════════════════
export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Сервер відповів ${res.status}`);
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Помилка ${res.status}`);
    err.status = res.status;
    err.code = data.code;
    err.payload = data;
    throw err;
  }
  return data;
}

// ══════════════════════════════════════════════════════════════
// ПОВІДОМЛЕННЯ
// ══════════════════════════════════════════════════════════════
let snackTimer = null;

export function snack(text, kind) {
  const el = document.getElementById('snack');
  if (!el) return;
  el.textContent = text;
  el.className = `snack show${kind ? ` ${kind}` : ''}`;
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

let toastTimer = null;

export function toast(icon, title, desc, accent) {
  const el = document.getElementById('toast');
  if (!el) return;
  document.getElementById('toast-icon').textContent = icon;
  document.getElementById('toast-title').textContent = title;
  document.getElementById('toast-desc').textContent = desc || '';
  el.style.borderColor = accent || 'var(--border)';
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

export function fmtBytes(n) {
  if (!n) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} дн ${h} год`;
  if (h > 0) return `${h} год ${m} хв`;
  return `${m} хв`;
}

// ══════════════════════════════════════════════════════════════
// ЛІЧИЛЬНИК ОНЛАЙН
// ══════════════════════════════════════════════════════════════
let onlineTimer = null;

async function pollOnline() {
  const pill = document.getElementById('online-pill');
  const count = document.getElementById('online-count');
  if (!pill || !count) return;
  try {
    const { online } = await api('GET', '/api/admin/online');
    count.textContent = online.total;
    pill.classList.remove('stale');
    pill.title =
      `${online.accounts} з акаунтом · ${online.guests} гостей\n` +
      `${online.withSocket} з відкритою грою · ${online.sockets} зʼєднань\n` +
      `вікно активності: ${online.windowMinutes} хв`;
  } catch {
    // Тихо: миготіти помилкою кожні 15 секунд гірше, ніж просто
    // показати, що дані застаріли.
    pill.classList.add('stale');
  }
}

function startOnlinePoll() {
  pollOnline();
  onlineTimer = setInterval(pollOnline, ONLINE_POLL_MS);
  // Коли вкладку згорнули, опитування безглузде.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearInterval(onlineTimer);
      onlineTimer = null;
    } else if (!onlineTimer) {
      pollOnline();
      onlineTimer = setInterval(pollOnline, ONLINE_POLL_MS);
    }
  });
}

// ══════════════════════════════════════════════════════════════
// ВКЛАДКИ
// ══════════════════════════════════════════════════════════════
function wireTabs() {
  const tabs = document.querySelector('.admin-tabs');
  if (!tabs) return;
  tabs.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    const name = btn.dataset.tab;
    tabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
    document.querySelectorAll('.admin-tab').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${name}`);
    });
    // Метрики важкі — не тримаємо опитування, коли вкладку не видно.
    if (name === 'metrics') initMetrics();
    else stopMetrics();
    history.replaceState(null, '', `#${name}`);
  });
}

// ══════════════════════════════════════════════════════════════
// СТАРТ
// ══════════════════════════════════════════════════════════════
function showGate(message, hint) {
  document.getElementById('admin-gate').classList.add('active');
  document.getElementById('admin-panel').classList.remove('active');
  document.getElementById('gate-message').textContent = message;
  document.getElementById('gate-hint').innerHTML = hint || '';
}

async function boot() {
  try {
    const { isAdmin, configured } = await api('GET', '/api/admin/whoami');

    if (!configured) {
      showGate('Адмін-панель не налаштована', `
        Задай змінну оточення зі списком адміністраторів і перезапусти сервер:
        <pre class="tiny" style="margin-top:8px;color:var(--p2)">PLOSHA_ADMIN_EMAILS=ти@example.com npm start</pre>
        Список навмисно живе поза базою: інакше доступ до бази означав би
        можливість підвищити себе до адміністратора.`);
      return;
    }
    if (!isAdmin) {
      showGate('Доступ лише для адміністраторів', `
        Увійди в гру акаунтом, пошта якого є в <code>PLOSHA_ADMIN_EMAILS</code>,
        і повернись сюди.`);
      return;
    }
  } catch (err) {
    showGate('Не вдалося перевірити доступ', escapeHtml(err.message));
    return;
  }

  document.getElementById('admin-gate').classList.remove('active');
  document.getElementById('admin-panel').classList.add('active');

  wireTabs();
  startOnlinePoll();
  initMetrics();
  initPixelize();

  // Пряме посилання на вкладку — зручно тримати конвертер у закладках.
  const hash = location.hash.replace('#', '');
  if (hash === 'pixelize') {
    document.querySelector('[data-tab="pixelize"]')?.click();
  }
}

boot();
