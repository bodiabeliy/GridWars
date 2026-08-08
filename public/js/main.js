/**
 * Точка входу клієнта: сесія, навігація, картки хабу.
 */

import {
  state, api, show, onScreen, onAnyScreen, initSession, connectSocket,
  snack, escapeHtml, renderProfileChip, clanAvatarHtml,
} from './core.js';
import { initI18n, t, languages, currentLang, setLanguage, applyStatic, onLanguageChange } from './i18n.js';
import { initAuth } from './auth.js';
import { initDaily, dailyTeaser } from './daily.js';
import { initBattle } from './battle.js';
import { initClans } from './clans.js';
import { initPvP } from './pvp.js';
import { initRating, ratingTeaser } from './rating.js';
import { initPwa, noteEngagement } from './pwa.js';

// ══════════════════════════════════════════════════════════════
// НАВІГАЦІЯ
// ══════════════════════════════════════════════════════════════
function wireNavigation() {
  // Будь-який елемент з data-goto перемикає екран — від кнопок "назад"
  // до великих карток на хабі.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-goto]');
    if (!el) return;
    e.preventDefault();
    show(el.dataset.goto);
  });

  document.getElementById('brand-home').addEventListener('click', () => show('hub-screen'));

  // Перемикач мови в шапці.
  const langSel = document.getElementById('lang-select');
  if (langSel) {
    langSel.innerHTML = languages()
      .map((l) => `<option value="${l.code}">${l.flag} ${l.name}</option>`)
      .join('');
    langSel.value = currentLang();
    langSel.addEventListener('change', () => setLanguage(langSel.value));
  }

  document.getElementById('modal-back').addEventListener('click', (e) => {
    if (e.target.id === 'modal-back') e.currentTarget.classList.remove('show');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') document.getElementById('modal-back').classList.remove('show');
  });
}

// ══════════════════════════════════════════════════════════════
// ХАБ
// ══════════════════════════════════════════════════════════════
async function renderHub() {
  const dailyFoot = document.getElementById('hub-daily-foot');
  const battleFoot = document.getElementById('hub-battle-foot');
  const clanFoot = document.getElementById('hub-clan-foot');

  // Клан — з профілю, він уже завантажений.
  const clan = state.profile?.clan;
  clanFoot.innerHTML = clan
    ? `<span class="mode-stat clan-mark">${clanAvatarHtml(clan, 20)}<b>${escapeHtml(clan.name)}</b></span>
       <span class="mode-stat">[${escapeHtml(clan.tag)}]</span>`
    : `<span class="mode-stat">${t('hub.noClanYet')}</span>`;

  // Картка рейтингу: ліга й очки сезону.
  const ratingFoot = document.getElementById('hub-rating-foot');
  if (ratingFoot) {
    if (state.profile?.isGuest) {
      ratingFoot.innerHTML = `<span class="mode-stat">${t('rating.needAccount')}</span>`;
    } else {
      ratingFoot.innerHTML = `<span class="mode-stat">${t('common.loading')}</span>`;
      ratingTeaser().then((r) => {
        if (!r?.summary) {
          ratingFoot.innerHTML = `<span class="mode-stat">${t('hub.loadFailed')}</span>`;
          return;
        }
        const lg = r.leagues.find((l) => l.id === r.summary.league.id);
        const lname = t(`league.${r.summary.league.id}`);
        ratingFoot.innerHTML = `
          <span class="mode-stat">${lg?.icon || '🏅'} <b>${escapeHtml(lname)}</b></span>
          <span class="mode-stat">${r.summary.seasonRp} RP</span>`;
      });
    }
  }

  // Дві картки тягнуть свої дані незалежно — повільна мережа не має
  // блокувати весь хаб.
  dailyTeaser().then((teaser) => {
    if (!teaser) {
      dailyFoot.innerHTML = `<span class="mode-stat">${t('hub.loadFailed')}</span>`;
      return;
    }
    const played = teaser.played
      ? `<span class="mode-stat">${t('hub.yourScore')}: <b>${teaser.yourScore}</b> · ${t('hub.place')} <b>${teaser.yourRank}</b></span>`
      : `<span class="mode-stat">${t('hub.notPlayedToday')}</span>`;
    dailyFoot.innerHTML = `
      <span class="mode-stat">${t('hub.figure')}: <b>${escapeHtml(teaser.artName)}</b></span>
      <span class="mode-stat">${t('hub.target')}: <b>${teaser.targetCells}</b> ${t('common.cells')}</span>
      <span class="mode-stat">${t('hub.playersCount')}: <b>${teaser.players}</b></span>
      ${played}`;
  });

  api
    .get('/api/battle?period=weekly')
    .then(({ event }) => {
      const clans = event.standings?.length || 0;
      const mine = event.myBoard;
      battleFoot.innerHTML = `
        <span class="mode-stat">${escapeHtml(event.periodLabel)} · <b>${event.size}×${event.size}</b></span>
        <span class="mode-stat">${t('hub.clansCount')}: <b>${clans}</b></span>
        ${
          mine
            ? `<span class="mode-stat">${t('hub.yourClan')}: <b>${Math.round(mine.stats.accuracy * 100)}%</b></span>`
            : ''
        }`;
    })
    .catch(() => {
      battleFoot.innerHTML = `<span class="mode-stat">${t('hub.eventUnavailable')}</span>`;
    });
}

// ══════════════════════════════════════════════════════════════
// СТАРТ
// ══════════════════════════════════════════════════════════════
async function boot() {
  // Мова першою: інакше перший кадр малюється ключами замість тексту.
  await initI18n();
  wireNavigation();

  try {
    // Ім'я з попередніх сесій — щоб не питати його щоразу.
    const savedName = localStorage.getItem('plosha.name') || undefined;
    const profile = await initSession(savedName);
    localStorage.setItem('plosha.name', profile.name);
  } catch (err) {
    console.error('[boot] session', err);
    snack(t('common.error'), 'bad');
  }

  connectSocket();

  // Авторизація першою: вона реєструє обробник, який core викликає
  // на 401, тож решта модулів може просто робити свої запити.
  initAuth();
  initRating();
  initDaily();
  initBattle();
  initClans();
  initPvP();

  // Посилання на адмінку показуємо лише тим, хто справді адміністратор.
  // Перевірка дешева й не блокує старт: якщо не вийшло — просто немає кнопки.
  api.get('/api/admin/whoami')
    .then(({ isAdmin }) => {
      if (!isAdmin) return;
      const link = document.createElement('a');
      link.className = 'btn btn-ghost btn-sm';
      link.href = '/admin.html';
      link.textContent = '⚙ Адмінка';
      document.querySelector('.app-header')?.insertBefore(link, document.getElementById('lang-select'));
    })
    .catch(() => { /* не адмін або сервер без адмінки */ });

  // PWA після решти: реєструє service worker і повертає екран,
  // якщо гру відкрили ярликом із манифесту.
  const shortcutScreen = initPwa();

  // Пропозицію встановити показуємо не одразу, а після того, як гравець
  // реально відкрив хоча б пару ігрових екранів — інакше її просто закривають.
  const ENGAGING = new Set(['daily-screen', 'battle-screen', 'rating-screen', 'game-screen']);
  onAnyScreen((id) => { if (ENGAGING.has(id)) noteEngagement(); });

  onScreen('hub-screen', renderHub);
  onLanguageChange(() => {
    applyStatic();
    if (state.screen === 'hub-screen') renderHub();
  });
  renderProfileChip();
  show(shortcutScreen || 'hub-screen');
}

boot();
