/**
 * РЕЙТИНГ І ЛІГИ — клієнтський екран.
 *
 * Показує лігу, сезонні очки, шкалу підвищення й три світові таблиці:
 * ТОП-100 світу, ТОП країни, ТОП друзів.
 *
 * Ключова частина пояснення для гравця — блок «як нараховуються очки».
 * Система за місцем менш очевидна, ніж «скільки набрав — стільки й
 * рейтингу», тож без пояснення вона виглядає як чорна скринька.
 */

import {
  state, api, show, onScreen, snack, toast, escapeHtml,
  fmtClock, setProfile, modal, closeModal, clanAvatarHtml,
} from './core.js';
import { t, onLanguageChange, fmtRelative } from './i18n.js';

const R = {
  summary: null,
  leagues: [],
  countries: [],
  scope: 'world',
  countryFilter: null,
  countdownTimer: null,
  loaded: false,
};

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════
export function initRating() {
  const scopes = document.getElementById('rating-scopes');
  if (scopes) {
    scopes.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-scope]');
      if (!btn) return;
      R.scope = btn.dataset.scope;
      scopes.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el === btn));
      renderScopeControls();
      loadTable();
    });
  }

  const signIn = document.getElementById('rating-signin');
  if (signIn) signIn.addEventListener('click', () => document.getElementById('profile-chip')?.click());

  // Перемикання мови має перемалювати динамічні частини екрана:
  // статичну розмітку оновлює сам i18n, а ці блоки будує JS.
  onLanguageChange(() => {
    if (state.screen === 'rating-screen' && R.loaded) {
      renderAll();
      loadTable();
    }
  });

  onScreen('rating-screen', load);
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ
// ══════════════════════════════════════════════════════════════
async function load() {
  const guestBox = document.getElementById('rating-guest');
  const body = document.getElementById('rating-body');
  const isGuest = !!state.profile?.isGuest;
  if (guestBox) guestBox.classList.toggle('hidden', !isGuest);
  if (body) body.style.display = isGuest ? 'none' : '';
  if (isGuest) return;

  try {
    const data = await api.get('/api/rating');
    R.summary = data.rating;
    R.leagues = data.leagues || [];
    R.countries = data.countries || [];
    R.loaded = true;
    if (data.profile) setProfile(data.profile);

    renderAll();
    renderScopeControls();
    await loadTable();
    startCountdown();
    showPromotionIfAny();
  } catch (err) {
    snack(err.message, 'bad');
  }
}

function renderAll() {
  renderLeagueCard();
  renderLadder();
  renderRpTable();
  renderSources();
  renderLog();
  const sub = document.getElementById('rating-subtitle');
  if (sub && R.summary) sub.textContent = t('rating.subtitle', { season: R.summary.season });
}

// ══════════════════════════════════════════════════════════════
// ЛІГА
// ══════════════════════════════════════════════════════════════
function leagueName(id) {
  const translated = t(`league.${id}`);
  return translated === `league.${id}` ? id : translated;
}

function leagueIcon(id) {
  return R.leagues.find((l) => l.id === id)?.icon || '🏅';
}

function renderLeagueCard() {
  const el = document.getElementById('league-card');
  if (!el || !R.summary) return;
  const s = R.summary;

  // «Очікувана ліга» прибирає головну ваду щотижневого підвищення:
  // без неї накопичені очки нічого видимого не змінюють до понеділка.
  const projected = s.projectedLeague
    ? `<div class="league-projected">↑ ${t('rating.projectedLeague')}: ${leagueIcon(s.projectedLeague.id)} ${escapeHtml(leagueName(s.projectedLeague.id))}</div>`
    : '';

  const next = s.nextLeague
    ? `<div class="league-next">${t('rating.toNext')}: <b>${s.toNext}</b> RP → ${leagueIcon(s.nextLeague.id)} ${escapeHtml(leagueName(s.nextLeague.id))}</div>
       <div class="progress" style="margin-top:9px"><div class="progress-fill" style="width:${Math.round(s.progress * 100)}%"></div></div>`
    : `<div class="league-next">${escapeHtml(leagueName(s.league.id))} — ${t('rating.bestLeague')}</div>`;

  el.innerHTML = `
    <div class="league-badge">${leagueIcon(s.league.id)}</div>
    <div class="league-name">${escapeHtml(leagueName(s.league.id))}</div>
    ${projected}
    <div class="league-rp">${s.seasonRp}</div>
    <div class="league-rp-label">${t('rating.seasonPoints')}</div>
    ${next}
    <div class="tiny muted" style="margin-top:12px;line-height:1.5">${t('rating.promotionExplain')}</div>
  `;
}

function renderLadder() {
  const el = document.getElementById('league-ladder');
  if (!el || !R.summary) return;
  const currentIdx = R.leagues.findIndex((l) => l.id === R.summary.league.id);

  el.innerHTML = R.leagues
    .map((l, i) => {
      const cls = i === currentIdx ? 'current' : i < currentIdx ? 'reached' : 'locked';
      return `<div class="ladder-row ${cls}">
        <span class="ladder-icon">${l.icon}</span>
        <span class="ladder-name">${escapeHtml(leagueName(l.id))}</span>
        <span class="ladder-min">${l.min}+</span>
        <span class="ladder-count">${l.count}</span>
      </div>`;
    })
    .join('');
}

function renderRpTable() {
  const el = document.getElementById('rp-table');
  if (!el) return;
  const rows = [
    [t('rating.tableTop100'), t('rating.tableTop100Value')],
    [t('rating.tableTop5'), '+60'],
    [t('rating.tableTop10'), '+50'],
    [t('rating.tableTop20'), '+40'],
    [t('rating.tableTop50'), '+20'],
    [t('rating.tableRest'), '+5'],
  ];
  el.innerHTML = rows
    .map(([label, value]) => `<div class="rp-row"><span>${label}</span><b>${value}</b></div>`)
    .join('');
}

function renderSources() {
  const el = document.getElementById('rp-sources');
  if (!el) return;
  const sources = [
    ['🧩', t('rating.sourceDaily'), t('rating.sourceDailyDesc')],
    ['🎨', t('rating.sourceBattle'), t('rating.sourceBattleDesc')],
    ['⚔️', t('rating.sourceRanked'), t('rating.sourceRankedDesc')],
  ];
  el.innerHTML = sources
    .map(([icon, name, desc]) => `<div class="rp-source">
      <span class="rp-source-icon">${icon}</span>
      <div><div class="rp-source-name">${name}</div><div class="rp-source-desc">${desc}</div></div>
    </div>`)
    .join('');
}

function renderLog() {
  const el = document.getElementById('rp-log');
  if (!el || !R.summary) return;
  const log = R.summary.recentRp || [];
  if (!log.length) {
    el.innerHTML = `<div class="empty-state"><span class="es-icon">✨</span>${t('rating.noRpYet')}</div>`;
    return;
  }
  const sourceLabel = {
    daily: t('rating.sourceDaily'),
    battle: t('rating.sourceBattle'),
    pvp: t('rating.sourceRanked'),
  };
  el.innerHTML = log
    .map((row) => {
      const tier = row.tier ? ` · ${t(`rating.tier${row.tier.charAt(0).toUpperCase()}${row.tier.slice(1)}`)}` : '';
      return `<div class="rp-log-row">
        <span class="rp-log-amount">+${row.amount}</span>
        <span class="rp-log-source">${escapeHtml(sourceLabel[row.source] || row.source)}${tier}</span>
        <span class="rp-log-when">${escapeHtml(fmtRelative(row.at))}</span>
      </div>`;
    })
    .join('');
}

// ══════════════════════════════════════════════════════════════
// ТАБЛИЦІ
// ══════════════════════════════════════════════════════════════
function renderScopeControls() {
  const el = document.getElementById('rating-scope-controls');
  if (!el) return;

  if (R.scope === 'country') {
    const current = R.countryFilter || R.summary?.country || '';
    el.innerHTML = `
      <label class="tiny muted">${t('rating.chooseCountry')}</label>
      <select id="rating-country" style="width:auto">
        <option value="">${t('rating.countryNotSet')}</option>
        ${R.countries.map((c) => `<option value="${c.code}"${c.code === current ? ' selected' : ''}>${c.flag} ${c.code}</option>`).join('')}
      </select>
      <button class="btn btn-ghost btn-sm" id="rating-save-country">${t('common.save')}</button>`;
    el.querySelector('#rating-country').onchange = (e) => {
      R.countryFilter = e.target.value || null;
      loadTable();
    };
    el.querySelector('#rating-save-country').onclick = saveCountry;
  } else if (R.scope === 'friends') {
    el.innerHTML = `
      <span class="tiny muted">${t('rating.friendCode')}:</span>
      <span class="friend-code">${escapeHtml(R.summary?.friendCode || '——')}</span>
      <span class="spacer"></span>
      <button class="btn btn-ghost btn-sm" id="rating-add-friend">${t('rating.addFriend')}</button>`;
    el.querySelector('#rating-add-friend').onclick = openAddFriend;
  } else {
    el.innerHTML = '';
  }
}

async function saveCountry() {
  try {
    const data = await api.post('/api/rating/country', { country: R.countryFilter });
    if (data.profile) setProfile(data.profile);
    if (R.summary) R.summary.country = data.country;
    snack(t('common.save'), 'ok');
    loadTable();
  } catch (err) {
    snack(err.message, 'bad');
  }
}

function openAddFriend() {
  modal(
    `<div class="modal-title">${t('rating.addFriend')}</div>
     <div class="auth-note">${t('rating.friendCode')}: <b class="friend-code">${escapeHtml(R.summary?.friendCode || '')}</b></div>
     <div class="field">
       <label>${t('rating.friendCodePlaceholder')}</label>
       <input type="text" id="fr-code" maxlength="6" class="tag-input" placeholder="ABC123">
     </div>
     <div id="fr-err" class="auth-error" style="display:none"></div>
     <div class="btn-row">
       <button class="btn btn-primary" id="fr-add">${t('rating.addFriend')}</button>
       <button class="btn btn-outline" id="fr-close">${t('common.close')}</button>
     </div>`,
    (box) => {
      const input = box.querySelector('#fr-code');
      const err = box.querySelector('#fr-err');
      input.oninput = () => { input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); };
      box.querySelector('#fr-close').onclick = closeModal;
      box.querySelector('#fr-add').onclick = async () => {
        try {
          await api.post('/api/friends', { code: input.value });
          closeModal();
          snack(t('rating.friendAdded'), 'ok');
          loadTable();
        } catch (e) {
          err.textContent = e.message;
          err.style.display = '';
        }
      };
      input.onkeydown = (e) => { if (e.key === 'Enter') box.querySelector('#fr-add').click(); };
    }
  );
}

async function loadTable() {
  const el = document.getElementById('rating-table');
  if (!el) return;
  const params = new URLSearchParams({ scope: R.scope });
  if (R.scope === 'country' && (R.countryFilter || R.summary?.country)) {
    params.set('country', R.countryFilter || R.summary.country);
  }

  try {
    const data = await api.get(`/api/rating/leaderboard?${params}`);
    renderTable(data.leaderboard);
  } catch (err) {
    el.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderTable(lb) {
  const el = document.getElementById('rating-table');
  if (!el) return;

  if (!lb.top.length) {
    const hint = R.scope === 'country' ? t('rating.noCountry')
      : R.scope === 'friends' ? t('rating.noFriends')
      : t('rating.noRpYet');
    el.innerHTML = `<div class="empty-state"><span class="es-icon">🏆</span>${hint}</div>`;
    return;
  }

  const medal = ['gold', 'silver', 'bronze'];
  const me = state.profile?.id;
  let html = lb.top.map((row) => {
    const cls = [row.rank <= 3 ? medal[row.rank - 1] : '', row.profileId === me ? 'me' : '']
      .filter(Boolean).join(' ');
    const flag = row.countryFlag ? `<span class="lb-sub">${row.countryFlag}</span>` : '';
    // Клан у таблиці приходить пласким: збираємо мінімальний обʼєкт,
    // якого вистачає значку (аватарка або заглушка з тегу).
    const clan = row.clanTag
      ? `<span class="lb-tag clan-mark">${clanAvatarHtml({ tag: row.clanTag, avatar: row.clanAvatar }, 18)}`
        + `<span class="clan-mark-text">${escapeHtml(row.clanTag)}</span></span>`
      : '';
    const streak = row.dailyStreak > 0 ? `<span class="lb-sub">🔥${row.dailyStreak}</span>` : '';
    return `<div class="lb-row ${cls}">
      <span class="lb-rank">${row.rank}</span>
      <span class="ladder-icon">${leagueIcon(row.league)}</span>
      <span class="lb-name">${escapeHtml(row.name)}</span>
      ${flag}${streak}${clan}
      <span class="lb-score">${row.seasonRp}</span>
    </div>`;
  }).join('');

  // Якщо гравця немає у видимій частині — показуємо його окремим рядком,
  // інакше таблиця нічого не каже про власну позицію.
  if (lb.you && !lb.top.some((r) => r.profileId === me)) {
    html += `<div class="lb-row me" style="margin-top:6px">
      <span class="lb-rank">${lb.you.rank}</span>
      <span class="ladder-icon">${leagueIcon(lb.you.league)}</span>
      <span class="lb-name">${escapeHtml(lb.you.name)}</span>
      <span class="lb-sub">${t('rating.topPercent', { percent: 100 - lb.you.percentile + 1 })}</span>
      <span class="lb-score">${lb.you.seasonRp}</span>
    </div>`;
  }
  el.innerHTML = html;
}

// ══════════════════════════════════════════════════════════════
// ПІДВИЩЕННЯ
// ══════════════════════════════════════════════════════════════

/** Показуємо святкування один раз, потім гасимо позначку на сервері. */
function showPromotionIfAny() {
  const promo = R.summary?.pendingPromotion;
  if (!promo) return;

  const burst = document.createElement('div');
  burst.className = 'promo-burst';
  burst.innerHTML = `
    <div>
      <div class="pb-icon">${leagueIcon(promo.to)}</div>
      <div class="pb-title">${t('rating.promoted')}</div>
      <div class="pb-sub">${t('rating.promotedTo', { league: leagueName(promo.to) })}</div>
    </div>`;
  burst.addEventListener('click', () => burst.remove());
  document.body.appendChild(burst);
  setTimeout(() => burst.remove(), 4200);

  api.post('/api/rating/promotion/ack', {}).catch(() => { /* не критично */ });
  if (R.summary) R.summary.pendingPromotion = null;
}

// ══════════════════════════════════════════════════════════════
// ВІДЛІК ДО ПІДВИЩЕННЯ
// ══════════════════════════════════════════════════════════════
function startCountdown() {
  if (R.countdownTimer) clearInterval(R.countdownTimer);
  const el = document.getElementById('rating-countdown');
  if (!el || !R.summary) return;

  const tick = () => {
    if (state.screen !== 'rating-screen') {
      clearInterval(R.countdownTimer);
      R.countdownTimer = null;
      return;
    }
    el.textContent = fmtClock(Math.max(0, R.summary.nextPromotionAt - Date.now()));
  };
  tick();
  R.countdownTimer = setInterval(tick, 1000);
}

/** Короткий підсумок для картки на хабі. */
export async function ratingTeaser() {
  try {
    const data = await api.get('/api/rating');
    return { summary: data.rating, leagues: data.leagues };
  } catch {
    return null;
  }
}
