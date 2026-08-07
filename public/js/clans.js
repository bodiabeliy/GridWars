/**
 * Клани — клієнтський екран.
 * Перегляд, створення, вступ, управління клановим складом.
 */

import { t } from './i18n.js';
import {
  state, api, onScreen,
  refreshProfile, setProfile,
  snack, modal, closeModal,
  escapeHtml, cosmeticIcon, cosmeticName,
  animateNumber,
} from './core.js';

// ══════════════════════════════════════════════════════════════
// ХЕЛПЕРИ
// ══════════════════════════════════════════════════════════════

const TAG_RE = /^[A-Z0-9]{2,5}$/;

const EMOJI_POOL = ['🛡️', '⚔️', '🔥', '⭐', '🐉', '🦅', '🌊', '⚡', '🎯', '👑', '🧊', '🌙'];
const COLOR_POOL = ['#e94560', '#00c2a8', '#f5a623', '#a78bfa', '#34d399', '#fb923c', '#7c5cbf', '#3b82f6'];

/** Повертає рядок назви ролі. */
function roleName(role) {
  if (role === 'leader') return t('clans.role.leader');
  if (role === 'officer') return t('clans.role.officer');
  return t('clans.role.member');
}

/** Повертає CSS-клас для ролі. */
function roleClass(role) {
  if (role === 'leader') return 'gold';
  if (role === 'officer') return 'silver';
  return '';
}

// ══════════════════════════════════════════════════════════════
// МІЙ КЛАН — РЕНДЕР
// ══════════════════════════════════════════════════════════════

/** Відображає блок коли у гравця є клан. */
function renderMyClan(clan) {
  const el = document.getElementById('clan-mine');
  if (!el) return;

  const myId = state.profile?.id;
  const isLeader = clan.leaderId === myId;

  const cosmeticsHtml = (clan.cosmetics || []).length
    ? `<div class="cosmetic-strip" style="margin:8px 0">${clan.cosmetics.map((c) =>
        `<span class="cosmetic">${cosmeticIcon(c)} ${cosmeticName(c)}</span>`
      ).join('')}</div>`
    : '';

  const membersHtml = (clan.members || []).map((m) => {
    const isMe = m.id === myId;
    const canChangeRole = isLeader && !isMe;
    const roleActions = canChangeRole
      ? `<div class="btn-row" style="margin-top:4px;gap:6px">
          ${m.role !== 'officer'
            ? `<button class="btn btn-xs btn-outline" data-member="${m.id}" data-role="officer">${t('clans.promote')}</button>`
            : ''}
          ${m.role !== 'member'
            ? `<button class="btn btn-xs btn-outline" data-member="${m.id}" data-role="member">${t('clans.demote')}</button>`
            : ''}
        </div>`
      : '';

    return `
      <div class="lb-row${isMe ? ' me' : ''}">
        <span class="role-badge${roleClass(m.role) ? ' ' + roleClass(m.role) : ''}">${roleName(m.role)}</span>
        <div class="lb-name">
          <span>${escapeHtml(m.name)}</span>
          ${roleActions}
        </div>
        <span class="lb-score">${m.rating}</span>
      </div>
    `;
  }).join('');

  el.innerHTML = `
    <div class="card-title" style="color:${escapeHtml(clan.color)}">
      ${escapeHtml(clan.emoji)} ${escapeHtml(clan.name)}
      <span class="muted" style="font-weight:400;font-size:.85em">[${escapeHtml(clan.tag)}]</span>
    </div>
    <div class="stat-grid" style="margin-bottom:10px">
      <div class="stat"><div class="stat-label">${t('clans.stats.rating')}</div><div class="stat-value gold" id="cm-rating">${clan.rating}</div></div>
      <div class="stat"><div class="stat-label">${t('clans.stats.members')}</div><div class="stat-value">${clan.memberCount}</div></div>
      <div class="stat"><div class="stat-label">${t('clans.stats.events')}</div><div class="stat-value">${clan.eventsPlayed || 0}</div></div>
      <div class="stat"><div class="stat-label">${t('clans.stats.wins')}</div><div class="stat-value gold">${clan.eventsWon || 0}</div></div>
    </div>
    ${cosmeticsHtml}
    <div class="panel-title">${t('clans.roster')}</div>
    <div class="lb-list" id="clan-members-list" style="max-height:300px;margin-bottom:14px">
      ${membersHtml}
    </div>
    <div class="btn-row">
      <button class="btn btn-outline bad" id="btn-leave-clan">${t('clans.leave')}</button>
    </div>
  `;

  // Делегуємо кнопки ролей
  el.querySelectorAll('[data-member][data-role]').forEach((btn) => {
    btn.onclick = async () => {
      const memberId = btn.dataset.member;
      const role = btn.dataset.role;
      try {
        const data = await api.post('/api/clans/role', { memberId, role });
        await refreshProfile();
        renderMyClan(data.clan);
        snack(t('clans.snack.roleUpdated'), 'ok');
      } catch (err) {
        snack(err.message, 'bad');
      }
    };
  });

  // Кнопка виходу
  const leaveBtn = el.querySelector('#btn-leave-clan');
  if (leaveBtn) {
    leaveBtn.onclick = () => confirmLeave();
  }
}

/** Модаль підтвердження виходу. */
function confirmLeave() {
  modal(
    `<div class="modal-title">${t('clans.leaveModal.title')}</div>
     <p style="margin:12px 0">${t('clans.leaveModal.body')}</p>
     <div class="btn-row" style="margin-top:16px">
       <button class="btn btn-outline bad" id="m-leave-confirm">${t('clans.leaveModal.confirm')}</button>
       <button class="btn btn-ghost" id="m-leave-cancel">${t('clans.leaveModal.cancel')}</button>
     </div>`,
    (box) => {
      box.querySelector('#m-leave-cancel').onclick = closeModal;
      box.querySelector('#m-leave-confirm').onclick = async () => {
        try {
          await api.post('/api/clans/leave');
          closeModal();
          await refreshProfile();
          await reloadClansScreen();
          snack(t('clans.snack.left'), 'ok');
        } catch (err) {
          snack(err.message, 'bad');
        }
      };
    }
  );
}

// ══════════════════════════════════════════════════════════════
// ФОРМА СТВОРЕННЯ ТА ВСТУПУ
// ══════════════════════════════════════════════════════════════

/** Відображає блок коли у гравця немає клану. */
function renderNoClan() {
  const el = document.getElementById('clan-mine');
  if (!el) return;

  const emojiBtns = EMOJI_POOL.map((e, i) =>
    `<button class="btn btn-xs emoji-pick${i === 0 ? ' active' : ''}" data-emoji="${e}">${e}</button>`
  ).join('');

  const colorBtns = COLOR_POOL.map((c, i) =>
    `<button class="btn btn-xs color-pick${i === 0 ? ' active' : ''}" data-color="${c}"
             style="background:${c};width:24px;height:24px;padding:0;border-radius:4px"></button>`
  ).join('');

  el.innerHTML = `
    <div class="card-title">${t('clans.mine.title')}</div>
    <p class="small muted" style="margin-bottom:12px">${t('clans.mine.noMember')}</p>

    <div class="panel-title">${t('clans.create.title')}</div>
    <div class="field">
      <label>${t('clans.create.labelName')}</label>
      <input type="text" id="create-clan-name" maxlength="28" placeholder="${t('clans.mine.title')}">
    </div>
    <div class="field">
      <label>${t('clans.create.labelTag')} <span class="muted">${t('clans.create.tagHint')}</span></label>
      <input type="text" id="create-clan-tag" maxlength="5" placeholder="CLAN" class="tag-input" style="text-transform:uppercase">
    </div>
    <div class="field">
      <label>${t('clans.create.labelEmoji')}</label>
      <div class="emoji-row" style="display:flex;flex-wrap:wrap;gap:4px">${emojiBtns}</div>
    </div>
    <div class="field">
      <label>${t('clans.create.labelColor')}</label>
      <div class="color-row" style="display:flex;flex-wrap:wrap;gap:6px">${colorBtns}</div>
    </div>
    <div id="create-clan-err" class="small" style="color:var(--bad);min-height:16px"></div>
    <button class="btn btn-primary btn-full" id="btn-create-clan" style="margin-bottom:16px">${t('clans.create.button')}</button>

    <div class="divider">${t('clans.join.divider')}</div>
    <div class="input-row" style="margin-top:12px">
      <input type="text" id="join-clan-tag" placeholder="${t('clans.join.placeholder')}" maxlength="5" class="tag-input" style="text-transform:uppercase">
      <button class="btn btn-outline btn-sm" id="btn-join-clan">${t('clans.join.button')}</button>
    </div>
    <div id="join-clan-err" class="small" style="color:var(--bad);min-height:16px"></div>
  `;

  // Трекінг вибраного емодзі та кольору
  let selectedEmoji = EMOJI_POOL[0];
  let selectedColor = COLOR_POOL[0];

  el.querySelectorAll('.emoji-pick').forEach((btn) => {
    btn.onclick = () => {
      el.querySelectorAll('.emoji-pick').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedEmoji = btn.dataset.emoji;
    };
  });

  el.querySelectorAll('.color-pick').forEach((btn) => {
    btn.onclick = () => {
      el.querySelectorAll('.color-pick').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedColor = btn.dataset.color;
    };
  });

  // Автоматична верхній регістр для тегу
  const tagInput = el.querySelector('#create-clan-tag');
  if (tagInput) {
    tagInput.oninput = () => {
      const pos = tagInput.selectionStart;
      tagInput.value = tagInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      tagInput.setSelectionRange(pos, pos);
    };
  }

  const joinTagInput = el.querySelector('#join-clan-tag');
  if (joinTagInput) {
    joinTagInput.oninput = () => {
      const pos = joinTagInput.selectionStart;
      joinTagInput.value = joinTagInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      joinTagInput.setSelectionRange(pos, pos);
    };
  }

  // Кнопка створення
  const createBtn = el.querySelector('#btn-create-clan');
  const createErrEl = el.querySelector('#create-clan-err');
  if (createBtn) {
    createBtn.onclick = async () => {
      const name = el.querySelector('#create-clan-name')?.value.trim();
      const tag = el.querySelector('#create-clan-tag')?.value.trim().toUpperCase();
      if (createErrEl) createErrEl.textContent = '';

      if (!name) {
        if (createErrEl) createErrEl.textContent = t('clans.create.errorName');
        return;
      }
      if (!TAG_RE.test(tag)) {
        if (createErrEl) createErrEl.textContent = t('clans.create.errorTag');
        return;
      }

      createBtn.disabled = true;
      try {
        const data = await api.post('/api/clans', {
          name,
          tag,
          emoji: selectedEmoji,
          color: selectedColor,
        });
        await refreshProfile();
        await reloadClansScreen();
        snack(t('clans.snack.created'), 'ok');
      } catch (err) {
        if (createErrEl) createErrEl.textContent = err.message;
        createBtn.disabled = false;
      }
    };
  }

  // Кнопка вступу
  const joinBtn = el.querySelector('#btn-join-clan');
  const joinErrEl = el.querySelector('#join-clan-err');
  if (joinBtn) {
    joinBtn.onclick = async () => {
      const tag = el.querySelector('#join-clan-tag')?.value.trim().toUpperCase();
      if (joinErrEl) joinErrEl.textContent = '';

      if (!TAG_RE.test(tag)) {
        if (joinErrEl) joinErrEl.textContent = t('clans.join.errorTag');
        return;
      }

      joinBtn.disabled = true;
      try {
        const data = await api.post('/api/clans/join', { tag });
        await refreshProfile();
        await reloadClansScreen();
        snack(t('clans.snack.joined'), 'ok');
      } catch (err) {
        if (joinErrEl) joinErrEl.textContent = err.message;
        joinBtn.disabled = false;
      }
    };
  }
}

// ══════════════════════════════════════════════════════════════
// СПИСОК КЛАНІВ
// ══════════════════════════════════════════════════════════════

function renderClanList(clans) {
  const el = document.getElementById('clan-list');
  if (!el) return;

  const myClanId = state.profile?.clan?.id || null;
  const hasClan = !!myClanId;

  if (!clans.length) {
    el.innerHTML = `<div class="muted small" style="padding:12px">${t('clans.list.empty')}</div>`;
    return;
  }

  el.innerHTML = clans.map((clan) => {
    const isMe = clan.id === myClanId;
    const cosmeticsHtml = (clan.cosmetics || []).length
      ? `<span style="margin-left:6px">${clan.cosmetics.map((c) => cosmeticIcon(c)).join('')}</span>`
      : '';
    const joinBtn = !hasClan
      ? `<button class="btn btn-xs btn-outline" data-clan-tag="${escapeHtml(clan.tag)}">${t('clans.list.joinButton')}</button>`
      : '';

    return `
      <div class="clan-row lb-row${isMe ? ' me' : ''}">
        <span class="lb-rank">${clan.rating}</span>
        <div class="lb-name">
          <span style="color:${escapeHtml(clan.color)}">${escapeHtml(clan.emoji)}</span>
          <b>${escapeHtml(clan.tag)}</b> ${escapeHtml(clan.name)}${cosmeticsHtml}
          <div class="lb-sub">${t('clans.list.memberCount', { count: clan.memberCount })} · ${t('clans.list.eventCount', { count: clan.eventsPlayed || 0 })} · ${t('clans.list.winCount', { count: clan.eventsWon || 0 })}</div>
        </div>
        ${joinBtn}
      </div>
    `;
  }).join('');

  // Прив'язуємо кнопки вступу
  el.querySelectorAll('[data-clan-tag]').forEach((btn) => {
    btn.onclick = async () => {
      const tag = btn.dataset.clanTag;
      btn.disabled = true;
      try {
        await api.post('/api/clans/join', { tag });
        await refreshProfile();
        await reloadClansScreen();
        snack(t('clans.snack.joined'), 'ok');
      } catch (err) {
        snack(err.message, 'bad');
        btn.disabled = false;
      }
    };
  });
}

// ══════════════════════════════════════════════════════════════
// ЗАВАНТАЖЕННЯ І РЕНДЕР ЕКРАНА
// ══════════════════════════════════════════════════════════════

async function reloadClansScreen() {
  try {
    const [mineData, listData] = await Promise.all([
      api.get('/api/clans/mine'),
      api.get('/api/clans'),
    ]);

    if (mineData.clan) {
      renderMyClan(mineData.clan);
    } else {
      renderNoClan();
    }

    renderClanList(listData.clans || []);
  } catch (err) {
    snack(err.message, 'bad');
  }
}

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ
// ══════════════════════════════════════════════════════════════

export function initClans() {
  onScreen('clans-screen', async () => {
    await reloadClansScreen();
  });
}
