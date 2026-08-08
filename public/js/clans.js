/**
 * Клани — клієнтський екран.
 * Перегляд, створення, запрошення, заявки, управління складом.
 *
 * Обсяг даних вирішує сервер: рядовому учаснику склад і черги просто не
 * приходять. Тут ми не «ховаємо» блоки, а малюємо те, що прийшло.
 */

import { t } from './i18n.js';
import {
  state, api, onScreen,
  refreshProfile,
  snack, modal, closeModal,
  escapeHtml, escapeAttr, cosmeticIcon, cosmeticName,
} from './core.js';

// ══════════════════════════════════════════════════════════════
// ХЕЛПЕРИ
// ══════════════════════════════════════════════════════════════

const TAG_RE = /^[A-Z0-9]{2,5}$/;
const CODE_RE = /^[A-Z0-9]{6}$/;

const COLOR_POOL = ['#e94560', '#00c2a8', '#f5a623', '#a78bfa', '#34d399', '#fb923c', '#7c5cbf', '#3b82f6'];

// Аватарку клієнт зменшує сам: 128×128 PNG — це десятки кілобайт замість
// кількох мегабайт із камери, і сервер не мусить нічого перекодовувати.
const AVATAR_SIDE = 128;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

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

/** Скільки лишилось до кінця дії запрошення — грубо, але зрозуміло. */
function remaining(expiresAt) {
  const left = (expiresAt || 0) - Date.now();
  if (left <= 0) return t('clans.time.expired');
  const days = Math.floor(left / 86400000);
  if (days >= 1) return t('clans.time.days', { count: days });
  const hours = Math.floor(left / 3600000);
  if (hours >= 1) return t('clans.time.hours', { count: hours });
  return t('clans.time.soon');
}

// ══════════════════════════════════════════════════════════════
// АВАТАРКА
// ══════════════════════════════════════════════════════════════

/**
 * Той самий детермінований відтінок, що й на сервері (FNV-1a по тегу).
 * Дублюється свідомо: значок мусить малюватись навіть тоді, коли
 * відповідь прийшла зі старого кешу сервісворкера і поля `avatar` в ній
 * ще немає.
 */
function fallbackAccent(tag) {
  let h = 2166136261;
  const s = String(tag || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hsl(${Math.abs(h) % 360} 58% 46%)`;
}

function avatarOf(clan) {
  const a = clan?.avatar || {};
  return {
    url: a.url || null,
    initials: (a.initials || clan?.tag || '??').slice(0, 2),
    color: a.color || clan?.color || '#7c5cbf',
    accent: a.accent || fallbackAccent(clan?.tag),
  };
}

/** Значок клану — або завантажена картинка, або детермінована заглушка. */
function avatarHtml(clan, size = 34) {
  const a = avatarOf(clan);
  const box = `width:${size}px;height:${size}px`;
  if (a.url) {
    return `<img class="clan-avatar" style="${box}" src="${escapeAttr(a.url)}" alt="${escapeAttr(clan?.tag || '')}">`;
  }
  return `<span class="clan-avatar clan-avatar-fb" style="${box};font-size:${Math.round(size * 0.36)}px;
    background:linear-gradient(135deg, ${escapeAttr(a.color)}, ${escapeAttr(a.accent)})"
  >${escapeHtml(a.initials)}</span>`;
}

/** Зменшує будь-яку картинку до квадратного PNG, обрізаючи по центру. */
async function toSquarePng(file) {
  if (!ACCEPTED_TYPES.includes(file.type)) throw new Error(t('clans.avatar.badType'));
  if (file.size > MAX_SOURCE_BYTES) throw new Error(t('clans.avatar.tooBig'));

  const bitmap = await decodeImage(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_SIDE;
  canvas.height = AVATAR_SIDE;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(
    bitmap,
    (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side,
    0, 0, AVATAR_SIDE, AVATAR_SIDE
  );
  if (bitmap.close) bitmap.close();
  return canvas.toDataURL('image/png');
}

function decodeImage(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  // Safari до 15 не вміє createImageBitmap із File.
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t('clans.avatar.readError'))); };
    img.src = url;
  });
}

/** Модаль зміни аватарки: вибір файлу, попередній перегляд, збереження. */
function avatarModal(clan, onDone) {
  modal(
    `<div class="modal-title">${t('clans.avatar.title')}</div>
     <p class="small muted" style="margin:10px 0 14px">${t('clans.avatar.hint')}</p>
     <div class="avatar-editor">
       <div id="m-avatar-preview">${avatarHtml(clan, 96)}</div>
       <div style="flex:1">
         <input type="file" id="m-avatar-file" accept="image/png,image/jpeg,image/webp" hidden>
         <button class="btn btn-outline btn-sm btn-full" id="m-avatar-pick">${t('clans.avatar.choose')}</button>
         <div class="small muted" id="m-avatar-note" style="margin-top:8px;min-height:16px"></div>
       </div>
     </div>
     <div class="btn-row" style="margin-top:16px">
       <button class="btn btn-primary" id="m-avatar-save" disabled>${t('clans.avatar.save')}</button>
       ${clan.avatar?.url ? `<button class="btn btn-outline bad" id="m-avatar-remove">${t('clans.avatar.remove')}</button>` : ''}
       <button class="btn btn-ghost" id="m-avatar-cancel">${t('clans.avatar.cancel')}</button>
     </div>`,
    (box) => {
      const fileInput = box.querySelector('#m-avatar-file');
      const preview = box.querySelector('#m-avatar-preview');
      const note = box.querySelector('#m-avatar-note');
      const saveBtn = box.querySelector('#m-avatar-save');
      let dataUrl = null;

      box.querySelector('#m-avatar-pick').onclick = () => fileInput.click();
      box.querySelector('#m-avatar-cancel').onclick = closeModal;

      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        note.textContent = '';
        try {
          dataUrl = await toSquarePng(file);
          preview.innerHTML = `<img class="clan-avatar" style="width:96px;height:96px" src="${escapeAttr(dataUrl)}" alt="">`;
          saveBtn.disabled = false;
        } catch (err) {
          dataUrl = null;
          saveBtn.disabled = true;
          note.textContent = err.message;
        }
      };

      saveBtn.onclick = async () => {
        if (!dataUrl) return;
        saveBtn.disabled = true;
        try {
          await api.post('/api/clans/avatar', { dataUrl });
          closeModal();
          snack(t('clans.avatar.updated'), 'ok');
          onDone();
        } catch (err) {
          note.textContent = err.message;
          saveBtn.disabled = false;
        }
      };

      const removeBtn = box.querySelector('#m-avatar-remove');
      if (removeBtn) {
        removeBtn.onclick = async () => {
          removeBtn.disabled = true;
          try {
            await api.post('/api/clans/avatar/remove');
            closeModal();
            snack(t('clans.avatar.removed'), 'ok');
            onDone();
          } catch (err) {
            note.textContent = err.message;
            removeBtn.disabled = false;
          }
        };
      }
    }
  );
}

// ══════════════════════════════════════════════════════════════
// МІЙ КЛАН — РЕНДЕР
// ══════════════════════════════════════════════════════════════

/** Шапка картки клану: аватарка, назва, тег. Спільна для всіх ролей. */
function clanHeadHtml(clan, { editable = false } = {}) {
  return `
    <div class="clan-head">
      <div class="clan-head-avatar${editable ? ' editable' : ''}" ${editable ? 'id="btn-clan-avatar" role="button" tabindex="0"' : ''}>
        ${avatarHtml(clan, 56)}
        ${editable ? `<span class="clan-head-edit">${t('clans.avatar.edit')}</span>` : ''}
      </div>
      <div style="min-width:0">
        <div class="card-title" style="color:${escapeAttr(clan.color)};margin:0">
          ${escapeHtml(clan.name)}
          <span class="muted" style="font-weight:400;font-size:.85em">[${escapeHtml(clan.tag)}]</span>
        </div>
        <div class="tiny muted">${t('clans.list.memberCount', { count: clan.memberCount })}${
          clan.viewerRole ? ` · ${roleName(clan.viewerRole)}` : ''
        }</div>
      </div>
    </div>
  `;
}

function statsHtml(clan) {
  const standing = clan.standing;
  return `
    <div class="stat-grid" style="margin-bottom:10px">
      <div class="stat"><div class="stat-label">${t('clans.stats.rating')}</div><div class="stat-value gold" id="cm-rating">${clan.rating}</div></div>
      <div class="stat"><div class="stat-label">${standing ? t('clans.stats.place') : t('clans.stats.members')}</div>
        <div class="stat-value">${standing ? `#${standing.rank}` : clan.memberCount}</div></div>
      <div class="stat"><div class="stat-label">${t('clans.stats.events')}</div><div class="stat-value">${clan.eventsPlayed || 0}</div></div>
      <div class="stat"><div class="stat-label">${t('clans.stats.wins')}</div><div class="stat-value gold">${clan.eventsWon || 0}</div></div>
    </div>
    ${standing ? `<div class="tiny muted" style="margin-bottom:10px">${
      t('clans.stats.standingNote', {
        rank: standing.rank, total: standing.totalClans,
        members: clan.memberCount, max: clan.maxMembers, winRate: standing.winRate,
      })
    }</div>` : ''}
  `;
}

function cosmeticsHtml(clan) {
  if (!(clan.cosmetics || []).length) return '';
  return `<div class="cosmetic-strip" style="margin:8px 0">${clan.cosmetics.map((c) =>
    `<span class="cosmetic">${cosmeticIcon(c)} ${cosmeticName(c)}</span>`
  ).join('')}</div>`;
}

/** Склад — приходить лише лідерові й офіцерам. */
function rosterHtml(clan) {
  const myId = state.profile?.id;
  return (clan.members || []).map((m) => {
    const isMe = m.id === myId;
    const isLeader = m.id === clan.leaderId;
    const actions = [];
    if (clan.isLeader && !isMe) {
      if (m.role !== 'officer') actions.push(`<button class="btn btn-xs btn-outline" data-member="${escapeAttr(m.id)}" data-role="officer">${t('clans.promote')}</button>`);
      if (m.role !== 'member') actions.push(`<button class="btn btn-xs btn-outline" data-member="${escapeAttr(m.id)}" data-role="member">${t('clans.demote')}</button>`);
      actions.push(`<button class="btn btn-xs btn-outline" data-transfer="${escapeAttr(m.id)}" data-name="${escapeAttr(m.name)}">${t('clans.transfer.button')}</button>`);
    }
    // Офіцер порядкує рядовими; офіцера й лідера чіпає тільки лідер.
    const kickable = !isMe && !isLeader && (clan.isLeader || m.role === 'member');
    if (kickable) actions.push(`<button class="btn btn-xs btn-outline bad" data-kick="${escapeAttr(m.id)}" data-name="${escapeAttr(m.name)}">${t('clans.kick.button')}</button>`);

    return `
      <div class="lb-row${isMe ? ' me' : ''}">
        <span class="role-badge${roleClass(m.role) ? ' ' + roleClass(m.role) : ''}">${roleName(m.role)}</span>
        <div class="lb-name">
          <span>${escapeHtml(m.name)}</span>
          <div class="lb-sub">${t('clans.roster.joined', { date: new Date(m.joinedAt).toLocaleDateString() })} · ${t('clans.roster.pixels', { count: m.battlePixels || 0 })}</div>
          ${actions.length ? `<div class="btn-row" style="margin-top:4px;gap:6px">${actions.join('')}</div>` : ''}
        </div>
        <span class="lb-score">${m.rating}</span>
      </div>
    `;
  }).join('');
}

/** Панель набору: код друга, надіслані запрошення, вхідні заявки. */
function recruitHtml(clan) {
  const invites = clan.invites || [];
  const requests = clan.requests || [];

  const inviteRows = invites.length
    ? invites.map((i) => `
        <div class="queue-row">
          <div class="lb-name">
            <span>${escapeHtml(i.name)}</span>
            <div class="lb-sub"><span class="friend-code-sm">${escapeHtml(i.code)}</span> · ${t('clans.invite.expires', { time: remaining(i.expiresAt) })}</div>
          </div>
          <button class="btn btn-xs btn-outline" data-revoke="${escapeAttr(i.id)}">${t('clans.invite.revoke')}</button>
        </div>`).join('')
    : `<div class="muted small" style="padding:8px 2px">${t('clans.invite.empty')}</div>`;

  const requestRows = requests.length
    ? requests.map((r) => `
        <div class="queue-row">
          <div class="lb-name">
            <span>${escapeHtml(r.name)}</span>
            <div class="lb-sub">${t('clans.stats.rating')}: ${r.rating} · ${t('clans.invite.expires', { time: remaining(r.expiresAt) })}</div>
            ${r.message ? `<div class="lb-sub">“${escapeHtml(r.message)}”</div>` : ''}
          </div>
          <div class="btn-row" style="gap:6px">
            <button class="btn btn-xs btn-primary" data-approve="${escapeAttr(r.id)}">${t('clans.requests.approve')}</button>
            <button class="btn btn-xs btn-outline bad" data-reject="${escapeAttr(r.id)}">${t('clans.requests.reject')}</button>
          </div>
        </div>`).join('')
    : `<div class="muted small" style="padding:8px 2px">${t('clans.requests.empty')}</div>`;

  return `
    <div class="panel-title">${t('clans.invite.title')}
      ${requests.length ? `<span class="queue-badge">${requests.length}</span>` : ''}
    </div>
    <p class="small muted" style="margin-bottom:8px">${t('clans.invite.hint')}</p>
    <div class="input-row">
      <input type="text" id="invite-code" maxlength="6" placeholder="${t('clans.invite.placeholder')}" class="tag-input" style="text-transform:uppercase">
      <button class="btn btn-outline btn-sm" id="btn-invite">${t('clans.invite.button')}</button>
    </div>
    <div id="invite-err" class="small" style="color:var(--bad);min-height:16px"></div>

    <div class="panel-title">${t('clans.invite.pendingTitle')}</div>
    <div class="queue-list">${inviteRows}</div>

    <div class="panel-title">${t('clans.requests.title')}</div>
    <div class="queue-list">${requestRows}</div>
  `;
}

/** Налаштування клану — лише лідерові. */
function settingsHtml(clan) {
  return `
    <div class="panel-title">${t('clans.settings.title')}</div>
    <label class="clan-toggle">
      <input type="checkbox" id="toggle-open-join" ${clan.openJoin ? 'checked' : ''}>
      <span>
        <b>${t('clans.settings.openJoin')}</b>
        <span class="tiny muted">${t('clans.settings.openJoinHint')}</span>
      </span>
    </label>
  `;
}

/** Відображає блок коли у гравця є клан. */
function renderMyClan(clan) {
  const el = document.getElementById('clan-mine');
  if (!el) return;

  const canManage = !!clan.canManage;

  el.innerHTML = `
    ${clanHeadHtml(clan, { editable: !!clan.isLeader })}
    ${statsHtml(clan)}
    ${cosmeticsHtml(clan)}
    ${canManage ? `
      <div class="panel-title">${t('clans.roster.title')}</div>
      <div class="lb-list" id="clan-members-list" style="max-height:300px;margin-bottom:14px">${rosterHtml(clan)}</div>
      ${recruitHtml(clan)}
      ${clan.isLeader ? settingsHtml(clan) : ''}
    ` : `
      <div class="clan-note">${t('clans.memberView.note')}</div>
      ${state.profile?.friendCode ? `<div class="tiny muted" style="margin-top:10px">${
        t('clans.invite.myCode')}: <b class="friend-code-sm">${escapeHtml(state.profile.friendCode)}</b></div>` : ''}
    `}
    <div class="btn-row" style="margin-top:14px">
      <button class="btn btn-outline bad" id="btn-leave-clan">${t('clans.leave')}</button>
    </div>
  `;

  bindClanActions(el, clan);
}

function bindClanActions(el, clan) {
  const reload = () => reloadClansScreen();

  const avatarBtn = el.querySelector('#btn-clan-avatar');
  if (avatarBtn) avatarBtn.onclick = () => avatarModal(clan, reload);

  el.querySelectorAll('[data-member][data-role]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/role', { memberId: btn.dataset.member, role: btn.dataset.role }, 'clans.snack.roleUpdated');
  });

  el.querySelectorAll('[data-kick]').forEach((btn) => {
    btn.onclick = () => confirmDanger(
      t('clans.kick.title'),
      // dataset.name повертає РОЗКОДОВАНЕ значення атрибута: escapeAttr
      // при малюванні кнопки тут уже не діє, а body потрапляє в innerHTML.
      t('clans.kick.body', { name: escapeHtml(btn.dataset.name) }),
      t('clans.kick.confirm'),
      async () => {
        await api.post('/api/clans/kick', { memberId: btn.dataset.kick });
        snack(t('clans.kick.done', { name: btn.dataset.name }), 'ok');
      }
    );
  });

  el.querySelectorAll('[data-transfer]').forEach((btn) => {
    btn.onclick = () => confirmDanger(
      t('clans.transfer.title'),
      // Те саме, що і з kick: значення з dataset уже розкодоване.
      t('clans.transfer.body', { name: escapeHtml(btn.dataset.name) }),
      t('clans.transfer.confirm'),
      async () => {
        await api.post('/api/clans/transfer', { memberId: btn.dataset.transfer });
        snack(t('clans.transfer.done', { name: btn.dataset.name }), 'ok');
      }
    );
  });

  el.querySelectorAll('[data-revoke]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/invite/revoke', { inviteId: btn.dataset.revoke }, 'clans.invite.revoked');
  });
  el.querySelectorAll('[data-approve]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/request/approve', { requestId: btn.dataset.approve }, 'clans.requests.approved');
  });
  el.querySelectorAll('[data-reject]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/request/reject', { requestId: btn.dataset.reject }, 'clans.requests.rejected');
  });

  const codeInput = el.querySelector('#invite-code');
  if (codeInput) codeInput.oninput = () => forceCode(codeInput);

  const inviteBtn = el.querySelector('#btn-invite');
  if (inviteBtn) {
    const errEl = el.querySelector('#invite-err');
    inviteBtn.onclick = async () => {
      const code = codeInput?.value.trim().toUpperCase() || '';
      if (errEl) errEl.textContent = '';
      if (!CODE_RE.test(code)) {
        if (errEl) errEl.textContent = t('clans.invite.errorCode');
        return;
      }
      inviteBtn.disabled = true;
      try {
        const data = await api.post('/api/clans/invite', { code });
        snack(data.joined ? t('clans.invite.joinedNow') : t('clans.invite.sent'), 'ok');
        await reload();
      } catch (err) {
        if (errEl) errEl.textContent = err.message;
        inviteBtn.disabled = false;
      }
    };
  }

  const openToggle = el.querySelector('#toggle-open-join');
  if (openToggle) {
    openToggle.onchange = async () => {
      openToggle.disabled = true;
      try {
        await api.post('/api/clans/settings', { openJoin: openToggle.checked });
        snack(t('clans.settings.saved'), 'ok');
        await reload();
      } catch (err) {
        snack(err.message, 'bad');
        openToggle.checked = !openToggle.checked;
        openToggle.disabled = false;
      }
    };
  }

  const leaveBtn = el.querySelector('#btn-leave-clan');
  if (leaveBtn) leaveBtn.onclick = () => confirmLeave();
}

/** Спільний обробник «натиснув — сервер — перемалювали». */
async function act(btn, url, body, okKey) {
  btn.disabled = true;
  try {
    await api.post(url, body);
    snack(t(okKey), 'ok');
    await refreshProfile();
    await reloadClansScreen();
  } catch (err) {
    snack(err.message, 'bad');
    btn.disabled = false;
  }
}

/**
 * ⚠️ `title`, `body` і `confirmLabel` потрапляють у modal() як РОЗМІТКА
 * (modal робить innerHTML). Рядки зі словника безпечні, але будь-яке
 * значення від гравця — ім'я, тег, назва клану — треба пропустити через
 * escapeHtml ДО виклику: i18next тут не екранує (escapeValue:false).
 */
function confirmDanger(title, body, confirmLabel, run) {
  modal(
    `<div class="modal-title">${title}</div>
     <p style="margin:12px 0">${body}</p>
     <div class="btn-row" style="margin-top:16px">
       <button class="btn btn-outline bad" id="m-danger-ok">${confirmLabel}</button>
       <button class="btn btn-ghost" id="m-danger-cancel">${t('clans.leaveModal.cancel')}</button>
     </div>`,
    (box) => {
      box.querySelector('#m-danger-cancel').onclick = closeModal;
      box.querySelector('#m-danger-ok').onclick = async () => {
        const btn = box.querySelector('#m-danger-ok');
        btn.disabled = true;
        try {
          await run();
          closeModal();
          await refreshProfile();
          await reloadClansScreen();
        } catch (err) {
          snack(err.message, 'bad');
          btn.disabled = false;
        }
      };
    }
  );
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
// ВХІДНІ ЗАПРОШЕННЯ ТА ВЛАСНІ ЗАЯВКИ
// ══════════════════════════════════════════════════════════════

/**
 * Запрошення показуються НАД формою створення: гравець, якого вже
 * покликали, найчастіше прийшов саме по цю кнопку.
 */
function invitationsHtml(invitations, outgoing) {
  if (!invitations.length && !outgoing.length) return '';

  const inviteRows = invitations.map((inv) => `
    <div class="queue-row">
      ${avatarHtml(inv.clan, 34)}
      <div class="lb-name">
        <span><b>[${escapeHtml(inv.clan.tag)}]</b> ${escapeHtml(inv.clan.name)}</span>
        <div class="lb-sub">${
          // escapeHtml тут ОБОВ'ЯЗКОВИЙ: i18next налаштований з
          // escapeValue:false (див. i18n.js), тому підставлене значення
          // потрапляє в innerHTML як розмітка, а не як текст. Ім'я
          // запрошувача задає він сам через POST /api/me/name.
          inv.invitedBy ? t('clans.invites.from', { name: escapeHtml(inv.invitedBy.name) }) : ''
        } · ${t('clans.invite.expires', { time: remaining(inv.expiresAt) })}</div>
      </div>
      <div class="btn-row" style="gap:6px">
        <button class="btn btn-xs btn-primary" data-accept="${escapeAttr(inv.id)}">${t('clans.invites.accept')}</button>
        <button class="btn btn-xs btn-outline" data-decline="${escapeAttr(inv.id)}">${t('clans.invites.decline')}</button>
      </div>
    </div>`).join('');

  const outgoingRows = outgoing.map((req) => `
    <div class="queue-row">
      ${avatarHtml(req.clan, 34)}
      <div class="lb-name">
        <span><b>[${escapeHtml(req.clan.tag)}]</b> ${escapeHtml(req.clan.name)}</span>
        <div class="lb-sub">${t('clans.outgoing.waiting')} · ${t('clans.invite.expires', { time: remaining(req.expiresAt) })}</div>
      </div>
      <button class="btn btn-xs btn-outline" data-cancel-req="${escapeAttr(req.id)}">${t('clans.outgoing.cancel')}</button>
    </div>`).join('');

  return `
    ${invitations.length ? `
      <div class="panel-title">${t('clans.invites.title')}<span class="queue-badge">${invitations.length}</span></div>
      <div class="queue-list" style="margin-bottom:14px">${inviteRows}</div>` : ''}
    ${outgoing.length ? `
      <div class="panel-title">${t('clans.outgoing.title')}</div>
      <div class="queue-list" style="margin-bottom:14px">${outgoingRows}</div>` : ''}
  `;
}

function bindInvitationActions(el) {
  el.querySelectorAll('[data-accept]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/invite/accept', { inviteId: btn.dataset.accept }, 'clans.invites.accepted');
  });
  el.querySelectorAll('[data-decline]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/invite/decline', { inviteId: btn.dataset.decline }, 'clans.invites.declined');
  });
  el.querySelectorAll('[data-cancel-req]').forEach((btn) => {
    btn.onclick = () => act(btn, '/api/clans/request/cancel', { requestId: btn.dataset.cancelReq }, 'clans.outgoing.canceled');
  });
}

// ══════════════════════════════════════════════════════════════
// ФОРМА СТВОРЕННЯ ТА ВСТУПУ
// ══════════════════════════════════════════════════════════════

/** Відображає блок коли у гравця немає клану. */
function renderNoClan(invitations = [], outgoing = []) {
  const el = document.getElementById('clan-mine');
  if (!el) return;

  const colorBtns = COLOR_POOL.map((c, i) =>
    `<button class="btn btn-xs color-pick${i === 0 ? ' active' : ''}" data-color="${c}"
             style="background:${c};width:24px;height:24px;padding:0;border-radius:4px"></button>`
  ).join('');

  el.innerHTML = `
    <div class="card-title">${t('clans.mine.title')}</div>
    <p class="small muted" style="margin-bottom:12px">${t('clans.mine.noMember')}</p>

    ${invitationsHtml(invitations, outgoing)}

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
      <label>${t('clans.create.labelColor')}</label>
      <div class="color-row" style="display:flex;flex-wrap:wrap;gap:6px">${colorBtns}</div>
      <div class="tiny muted" style="margin-top:6px">${t('clans.create.avatarLater')}</div>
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

  bindInvitationActions(el);

  let selectedColor = COLOR_POOL[0];
  el.querySelectorAll('.color-pick').forEach((btn) => {
    btn.onclick = () => {
      el.querySelectorAll('.color-pick').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedColor = btn.dataset.color;
    };
  });

  const tagInput = el.querySelector('#create-clan-tag');
  if (tagInput) tagInput.oninput = () => forceTag(tagInput);
  const joinTagInput = el.querySelector('#join-clan-tag');
  if (joinTagInput) joinTagInput.oninput = () => forceTag(joinTagInput);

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
        await api.post('/api/clans', { name, tag, color: selectedColor });
        await refreshProfile();
        await reloadClansScreen();
        snack(t('clans.snack.created'), 'ok');
      } catch (err) {
        if (createErrEl) createErrEl.textContent = err.message;
        createBtn.disabled = false;
      }
    };
  }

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
        await requestJoin(tag);
      } catch (err) {
        if (joinErrEl) joinErrEl.textContent = err.message;
        joinBtn.disabled = false;
      }
    };
  }
}

/** Вступ за тегом: відчинений клан пускає одразу, зачинений — бере заявку. */
async function requestJoin(tag) {
  const data = await api.post('/api/clans/join', { tag });
  await refreshProfile();
  await reloadClansScreen();
  snack(data.pending ? t('clans.join.requested') : t('clans.snack.joined'), 'ok');
}

function forceTag(input) {
  const pos = input.selectionStart;
  input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  input.setSelectionRange(pos, pos);
}

function forceCode(input) {
  const pos = input.selectionStart;
  input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  input.setSelectionRange(pos, pos);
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
    const cosmetics = (clan.cosmetics || []).length
      ? `<span style="margin-left:6px">${clan.cosmetics.map((c) => cosmeticIcon(c)).join('')}</span>`
      : '';
    const joinBtn = !hasClan
      ? `<button class="btn btn-xs btn-outline" data-clan-tag="${escapeAttr(clan.tag)}">${t('clans.list.joinButton')}</button>`
      : '';

    return `
      <div class="clan-row lb-row${isMe ? ' me' : ''}">
        <span class="lb-rank">${clan.rating}</span>
        ${avatarHtml(clan, 34)}
        <div class="lb-name">
          <b>${escapeHtml(clan.tag)}</b> ${escapeHtml(clan.name)}${cosmetics}
          <div class="lb-sub">${t('clans.list.memberCount', { count: clan.memberCount })} · ${t('clans.list.eventCount', { count: clan.eventsPlayed || 0 })} · ${t('clans.list.winCount', { count: clan.eventsWon || 0 })}</div>
        </div>
        ${joinBtn}
      </div>
    `;
  }).join('');

  el.querySelectorAll('[data-clan-tag]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await requestJoin(btn.dataset.clanTag);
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
      renderNoClan(mineData.invitations || [], mineData.outgoing || []);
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
