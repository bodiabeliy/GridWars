'use strict';
/**
 * Клани — соціальна одиниця режиму "Pixel Art Battle".
 *
 * Три ролі, ліміт складу, рейтинг із нагород за події.
 *
 * ── ЯК ПОТРАПИТИ В КЛАН ───────────────────────────────────────────
 * Двома шляхами, і обидва потребують згоди обох сторін:
 *   запрошення — лідер чи офіцер кличе за кодом друга, гравець приймає;
 *   заявка     — гравець стукає за тегом, лідер чи офіцер пускає.
 * Вхід «знаю тег — я всередині» лишився, але вимкнений за замовчуванням
 * і вмикається прапорцем `openJoin`: інакше запрошення були б декорацією,
 * бо тег однаково відчиняє двері всім, хто його побачив у чаті.
 *
 * ── ХТО ЩО БАЧИТЬ ─────────────────────────────────────────────────
 * `publicClan` віддає три різні обсяги залежно від того, ХТО дивиться
 * (див. коментар над функцією). Обрізання відбувається тут, на сервері:
 * дані, яких гравцеві не належить бачити, не мають потрапляти в
 * відповідь узагалі — сховати їх у клієнті це не захист.
 */

const { randomUUID } = require('crypto');
const store = require('./store');
const profiles = require('./profiles');
const uploads = require('./uploads');

const MAX_MEMBERS = 200;
const TAG_RE = /^[A-Z0-9]{2,5}$/;
const FRIEND_CODE_LEN = 6;

const ROLE_LEADER = 'leader';
const ROLE_OFFICER = 'officer';
const ROLE_MEMBER = 'member';

/** Обсяг даних у публічному поданні клану. */
const VIEW_OUTSIDER = 'outsider';
const VIEW_MEMBER = 'member';
const VIEW_MANAGER = 'manager';

/**
 * Тиждень. Запрошення без строку — це і сміття в черзі, і дірка: склад
 * клану за місяць змінюється, лідер може бути вже інший, а гравець
 * приймає запрошення, якого ніхто не памʼятає. Тижня досить, щоб людина
 * зайшла в гру після паузи, і замало, щоб черга загнила.
 * Заявки живуть стільки ж — з тієї самої причини.
 */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 60;

// Емодзі більше НЕ обличчя клану — ним стала аватарка. Поле лишається в
// моделі свідомо: воно зарезервоване під майбутні реакції (клан реагує
// емодзі на чужі полотна). Не прибирати при «прибиранні».
const EMOJI_POOL = ['🛡️', '⚔️', '🔥', '⭐', '🐉', '🦅', '🌊', '⚡', '🎯', '👑', '🧊', '🌙'];

function normalizeTag(tag) {
  return String(tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
}

function sanitizeClanName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 28) || 'Новий клан';
}

function normalizeFriendCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// ═══════════════════════════════════════════════════════════════
// МІГРАЦІЯ
// ═══════════════════════════════════════════════════════════════

/**
 * Лінива міграція: клани, створені до запрошень і аватарок, дістають
 * нові поля при першому зверненні. Так стара база й `tools/seed.js`,
 * який ліпить клани напряму, працюють без окремого скрипта міграції.
 */
function ensureClanFields(clan) {
  if (!clan) return null;
  let changed = false;
  if (!Array.isArray(clan.invites)) { clan.invites = []; changed = true; }
  if (!Array.isArray(clan.requests)) { clan.requests = []; changed = true; }
  if (typeof clan.openJoin !== 'boolean') { clan.openJoin = false; changed = true; }
  if (clan.avatar === undefined) { clan.avatar = null; changed = true; }
  if (changed) store.save();
  return clan;
}

/** Прибирає прострочені записи. Повертає true, якщо щось зникло. */
function pruneQueues(clan) {
  const now = Date.now();
  const before = clan.invites.length + clan.requests.length;
  clan.invites = clan.invites.filter((i) => i.expiresAt > now);
  clan.requests = clan.requests.filter((r) => r.expiresAt > now);
  return clan.invites.length + clan.requests.length !== before;
}

// ═══════════════════════════════════════════════════════════════
// ДОСТУП
// ═══════════════════════════════════════════════════════════════

function memberOf(clan, profileId) {
  return clan ? clan.members.find((m) => m.id === profileId) || null : null;
}

function roleOf(clan, profileId) {
  return memberOf(clan, profileId)?.role || null;
}

/** Лідер і офіцери — ті, хто веде набір: запрошують, пускають, виганяють. */
function canManage(clan, profileId) {
  const role = roleOf(clan, profileId);
  return role === ROLE_LEADER || role === ROLE_OFFICER;
}

/** Клан діяча з перевіркою прав. Один вхід для всіх модеративних дій. */
function managedClan(actorId) {
  const profile = profiles.getById(actorId);
  if (!profile || !profile.clanId) return { error: 'Ти не у клані' };
  const clan = getById(profile.clanId);
  if (!clan) return { error: 'Клан не знайдено' };
  if (!canManage(clan, actorId)) return { error: 'Потрібні права лідера або офіцера' };
  return { clan };
}

// ═══════════════════════════════════════════════════════════════
// СТВОРЕННЯ ТА БАЗОВІ ЧИТАННЯ
// ═══════════════════════════════════════════════════════════════

function createClan(leaderId, { name, tag, emoji, color, openJoin } = {}) {
  const db = store.get();
  const leader = profiles.getById(leaderId);
  if (!leader) return { error: 'Профіль не знайдено' };
  if (leader.clanId) return { error: 'Спочатку вийди з поточного клану' };

  const cleanTag = normalizeTag(tag);
  if (!TAG_RE.test(cleanTag)) return { error: 'Тег: 2–5 символів, лише латиниця й цифри' };
  if (db.tagIndex[cleanTag]) return { error: `Тег [${cleanTag}] вже зайнятий` };

  const id = randomUUID();
  const clan = {
    id,
    tag: cleanTag,
    name: sanitizeClanName(name),
    // Зарезервовано під реакції — не візуальна ідентичність клану.
    emoji: emoji || EMOJI_POOL[Math.floor(Math.random() * EMOJI_POOL.length)],
    avatar: null,
    color: /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#7c5cbf',
    leaderId,
    members: [{ id: leaderId, role: ROLE_LEADER, joinedAt: Date.now() }],
    invites: [],
    requests: [],
    openJoin: openJoin === true,
    rating: 0,
    cosmetics: [],
    eventsPlayed: 0,
    eventsWon: 0,
    createdAt: Date.now(),
  };

  db.clans[id] = clan;
  db.tagIndex[cleanTag] = id;
  leader.clanId = id;
  dropPendingFor(leaderId);
  store.save();
  return { clan };
}

function getById(id) {
  return ensureClanFields(store.get().clans[id] || null);
}

function getByTag(tag) {
  const db = store.get();
  const id = db.tagIndex[normalizeTag(tag)];
  return id ? getById(id) : null;
}

/**
 * Прямий вступ БЕЗ перевірки згоди клану.
 *
 * Це привілейований примітив: ним користуються прийняття запрошення,
 * схвалення заявки, відкритий клан і сідер. Публічний шлях («знаю тег»)
 * іде через `requestJoin`, який поважає `openJoin`.
 */
function joinClan(profileId, tag) {
  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (profile.clanId) return { error: 'Ти вже у клані' };

  const clan = getByTag(tag);
  if (!clan) return { error: 'Клан не знайдено' };
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };

  clan.members.push({ id: profileId, role: ROLE_MEMBER, joinedAt: Date.now() });
  profile.clanId = clan.id;
  dropPendingFor(profileId);
  store.save();
  return { clan };
}

/**
 * Публічний шлях за тегом.
 * Відчинений клан пускає одразу, зачинений — ставить заявку в чергу.
 */
function requestJoin(profileId, tag, { message } = {}) {
  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (profile.clanId) return { error: 'Ти вже у клані' };

  const clan = getByTag(tag);
  if (!clan) return { error: 'Клан не знайдено' };
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };
  pruneQueues(clan);

  // Клан уже кликав цього гравця — обидві сторони згодні, тягнути з
  // чергою немає сенсу.
  const invited = clan.invites.some((i) => i.profileId === profileId);
  if (invited || clan.openJoin) {
    const joined = joinClan(profileId, clan.tag);
    return joined.error ? joined : { clan: joined.clan, joined: true };
  }

  if (clan.requests.some((r) => r.profileId === profileId)) {
    return { error: 'Заявку вже надіслано, чекай на відповідь' };
  }
  if (clan.requests.length >= MAX_PENDING) return { error: 'Черга заявок переповнена' };

  const request = {
    id: randomUUID(),
    profileId,
    message: String(message || '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
    createdAt: Date.now(),
    expiresAt: Date.now() + INVITE_TTL_MS,
  };
  clan.requests.push(request);
  store.save();
  return { request: publicRequest(request), pending: true, clan };
}

function leaveClan(profileId) {
  const db = store.get();
  const profile = profiles.getById(profileId);
  if (!profile || !profile.clanId) return { error: 'Ти не у клані' };

  const clan = getById(profile.clanId);
  profile.clanId = null;
  if (!clan) {
    store.save();
    return { ok: true };
  }

  clan.members = clan.members.filter((m) => m.id !== profileId);
  clan.invites = clan.invites.filter((i) => i.profileId !== profileId);
  clan.requests = clan.requests.filter((r) => r.profileId !== profileId);

  if (clan.members.length === 0) {
    // Порожній клан розпускається, тег звільняється, аватарка не лишається
    // сиротою на диску.
    disposeAvatar(clan);
    delete db.tagIndex[clan.tag];
    delete db.clans[clan.id];
  } else if (clan.leaderId === profileId) {
    // Лідерство переходить до найстаршого офіцера, інакше — до найстарішого учасника.
    const officer = clan.members.find((m) => m.role === ROLE_OFFICER);
    const heir = officer || clan.members.slice().sort((a, b) => a.joinedAt - b.joinedAt)[0];
    heir.role = ROLE_LEADER;
    clan.leaderId = heir.id;
  }
  store.save();
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════
// МОДЕРАЦІЯ СКЛАДУ
// ═══════════════════════════════════════════════════════════════

function setRole(actorId, targetId, role) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер може змінювати ролі' };
  if (![ROLE_OFFICER, ROLE_MEMBER].includes(role)) return { error: 'Невідома роль' };
  const member = memberOf(clan, targetId);
  if (!member) return { error: 'Учасника не знайдено' };
  if (member.id === clan.leaderId) return { error: 'Не можна змінити роль лідера' };
  member.role = role;
  store.save();
  return { clan };
}

/**
 * Вигнати учасника.
 * Офіцер порядкує рядовими, але не рівнею: розжалувати чи вигнати
 * офіцера може лише лідер — інакше двоє офіцерів здатні вичистити
 * клан один одному за спиною лідера.
 */
function kickMember(actorId, targetId) {
  const found = managedClan(actorId);
  if (found.error) return found;
  const { clan } = found;

  if (actorId === targetId) return { error: 'Себе виганяти не треба — просто вийди' };
  const member = memberOf(clan, targetId);
  if (!member) return { error: 'Учасника не знайдено' };
  if (member.id === clan.leaderId) return { error: 'Лідера не можна вигнати' };
  if (member.role === ROLE_OFFICER && clan.leaderId !== actorId) {
    return { error: 'Офіцера може вигнати лише лідер' };
  }

  clan.members = clan.members.filter((m) => m.id !== targetId);
  const profile = profiles.getById(targetId);
  if (profile) profile.clanId = null;
  store.save();
  return { clan, kicked: targetId };
}

/** Передати клан іншому. Колишній лідер лишається офіцером. */
function transferLeadership(actorId, targetId) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер може передати клан' };
  const heir = memberOf(clan, targetId);
  if (!heir) return { error: 'Учасника не знайдено' };
  if (heir.id === actorId) return { error: 'Ти вже лідер' };

  memberOf(clan, actorId).role = ROLE_OFFICER;
  heir.role = ROLE_LEADER;
  clan.leaderId = heir.id;
  store.save();
  return { clan };
}

/** Відчинені двері — рішення лідера, не офіцера: це налаштування безпеки. */
function setOpenJoin(actorId, value) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер змінює налаштування клану' };
  clan.openJoin = value === true;
  store.save();
  return { clan };
}

// ═══════════════════════════════════════════════════════════════
// ЗАПРОШЕННЯ
// ═══════════════════════════════════════════════════════════════

/**
 * Пошук за кодом друга.
 *
 * Код — правильна ручка для запрошень: він короткий, ним не страшно
 * поділитись у чаті, і він не видає пошту. Шукаємо серед власників
 * акаунтів: гість однаково не може бути в клані.
 */
function findByFriendCode(code) {
  const db = store.get();
  return Object.values(db.profiles).find((p) => p.friendCode === code && p.accountId) || null;
}

function inviteByFriendCode(actorId, code) {
  const found = managedClan(actorId);
  if (found.error) return found;
  const { clan } = found;

  const clean = normalizeFriendCode(code);
  if (clean.length !== FRIEND_CODE_LEN) return { error: 'Код друга — 6 символів' };

  const actor = profiles.getById(actorId);
  if (clean === actor?.friendCode) return { error: 'Це твій власний код' };

  const target = findByFriendCode(clean);
  // Однакова відповідь на «немає такого» і «гість»: інакше код
  // перетворюється на перебірник існуючих гравців.
  if (!target) return { error: 'Гравця з таким кодом не знайдено' };
  if (target.clanId) return { error: 'Гравець уже в клані' };

  pruneQueues(clan);
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };
  if (clan.members.length + clan.invites.length >= MAX_MEMBERS) {
    return { error: 'Стільки запрошень уже надіслано — дочекайся відповідей' };
  }
  if (clan.invites.some((i) => i.profileId === target.id)) {
    return { error: 'Запрошення цьому гравцеві вже надіслано' };
  }
  if (clan.invites.length >= MAX_PENDING) return { error: 'Черга запрошень переповнена' };

  // Гравець сам стукав у цей клан — запрошення у відповідь означає згоду обох.
  if (clan.requests.some((r) => r.profileId === target.id)) {
    const joined = joinClan(target.id, clan.tag);
    if (joined.error) return joined;
    return { clan, joined: true, profileId: target.id };
  }

  const invite = {
    id: randomUUID(),
    profileId: target.id,
    code: clean,
    invitedBy: actorId,
    createdAt: Date.now(),
    expiresAt: Date.now() + INVITE_TTL_MS,
  };
  clan.invites.push(invite);
  store.save();
  return { invite: publicInvite(clan, invite), clan };
}

function revokeInvite(actorId, inviteId) {
  const found = managedClan(actorId);
  if (found.error) return found;
  const { clan } = found;

  const before = clan.invites.length;
  clan.invites = clan.invites.filter((i) => i.id !== inviteId);
  if (clan.invites.length === before) return { error: 'Запрошення не знайдено' };
  store.save();
  return { ok: true, clan };
}

/** Знаходить запрошення за id серед усіх кланів — гравець знає лише id. */
function findInvite(inviteId) {
  const db = store.get();
  for (const clan of Object.values(db.clans)) {
    ensureClanFields(clan);
    const invite = clan.invites.find((i) => i.id === inviteId);
    if (invite) return { clan, invite };
  }
  return null;
}

function findRequest(requestId) {
  const db = store.get();
  for (const clan of Object.values(db.clans)) {
    ensureClanFields(clan);
    const request = clan.requests.find((r) => r.id === requestId);
    if (request) return { clan, request };
  }
  return null;
}

function acceptInvite(profileId, inviteId) {
  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (profile.clanId) return { error: 'Ти вже у клані' };

  const hit = findInvite(inviteId);
  if (!hit) return { error: 'Запрошення не знайдено' };
  const { clan, invite } = hit;
  if (invite.profileId !== profileId) return { error: 'Запрошення не знайдено' };
  if (invite.expiresAt <= Date.now()) {
    pruneQueues(clan);
    store.save();
    return { error: 'Термін запрошення минув' };
  }
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };

  // Черги чистить сам joinClan — інакше при невдалому вступі гравець
  // лишився б і без клану, і без запрошення.
  const joined = joinClan(profileId, clan.tag);
  return joined.error ? joined : { clan };
}

function declineInvite(profileId, inviteId) {
  const hit = findInvite(inviteId);
  if (!hit || hit.invite.profileId !== profileId) return { error: 'Запрошення не знайдено' };
  hit.clan.invites = hit.clan.invites.filter((i) => i.id !== inviteId);
  store.save();
  return { ok: true };
}

/** Що бачить запрошений: клан очима стороннього + хто покликав. */
function listInvitesForProfile(profileId) {
  const db = store.get();
  const now = Date.now();
  const out = [];
  for (const clan of Object.values(db.clans)) {
    ensureClanFields(clan);
    for (const invite of clan.invites) {
      if (invite.profileId !== profileId || invite.expiresAt <= now) continue;
      const by = profiles.getById(invite.invitedBy);
      out.push({
        id: invite.id,
        clan: publicClan(clan),
        invitedBy: by ? { id: by.id, name: by.name } : null,
        createdAt: invite.createdAt,
        expiresAt: invite.expiresAt,
      });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

// ═══════════════════════════════════════════════════════════════
// ЗАЯВКИ
// ═══════════════════════════════════════════════════════════════

function approveRequest(actorId, requestId) {
  const found = managedClan(actorId);
  if (found.error) return found;
  const { clan } = found;

  const request = clan.requests.find((r) => r.id === requestId);
  if (!request) return { error: 'Заявку не знайдено' };
  if (request.expiresAt <= Date.now()) {
    pruneQueues(clan);
    store.save();
    return { error: 'Термін заявки минув' };
  }
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };

  const joined = joinClan(request.profileId, clan.tag);
  if (joined.error) return joined;
  return { clan, profileId: request.profileId };
}

function rejectRequest(actorId, requestId) {
  const found = managedClan(actorId);
  if (found.error) return found;
  const { clan } = found;

  const before = clan.requests.length;
  clan.requests = clan.requests.filter((r) => r.id !== requestId);
  if (clan.requests.length === before) return { error: 'Заявку не знайдено' };
  store.save();
  return { ok: true, clan };
}

/** Гравець забирає власну заявку. */
function cancelJoinRequest(profileId, requestId) {
  const hit = findRequest(requestId);
  if (!hit || hit.request.profileId !== profileId) return { error: 'Заявку не знайдено' };
  hit.clan.requests = hit.clan.requests.filter((r) => r.id !== requestId);
  store.save();
  return { ok: true };
}

/** Власні надіслані заявки — щоб гравець бачив, куди він уже стукав. */
function listRequestsForProfile(profileId) {
  const db = store.get();
  const now = Date.now();
  const out = [];
  for (const clan of Object.values(db.clans)) {
    ensureClanFields(clan);
    for (const request of clan.requests) {
      if (request.profileId !== profileId || request.expiresAt <= now) continue;
      out.push({
        id: request.id,
        clan: publicClan(clan),
        createdAt: request.createdAt,
        expiresAt: request.expiresAt,
      });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Гравець потрапив у клан — його запрошення й заявки в усі інші клани
 * більше не мають сенсу. Без цього черги чужих кланів заростають
 * записами, які однаково впадуть на «Ти вже у клані».
 */
function dropPendingFor(profileId) {
  const db = store.get();
  for (const clan of Object.values(db.clans)) {
    if (!Array.isArray(clan.invites) || !Array.isArray(clan.requests)) continue;
    clan.invites = clan.invites.filter((i) => i.profileId !== profileId);
    clan.requests = clan.requests.filter((r) => r.profileId !== profileId);
  }
}

// ═══════════════════════════════════════════════════════════════
// АВАТАРКА
// ═══════════════════════════════════════════════════════════════

/**
 * Обличчя клану міняє лідер: аватарка — це бренд, а не поточна
 * модерація, тож офіцерам сюди не треба.
 *
 * @param {string} actorId
 * @param {string|Buffer} input  data URL із клієнта або готові байти
 */
function setAvatar(actorId, input) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер може змінити аватарку' };

  const saved = uploads.saveClanAvatar(clan.id, input, { replaces: clan.avatar?.file });
  if (saved.error) return saved;

  clan.avatar = {
    file: saved.file,
    version: saved.version,
    mime: saved.mime,
    bytes: saved.bytes,
    updatedAt: Date.now(),
  };
  store.save();
  return { clan, avatar: avatarFor(clan) };
}

function removeAvatar(actorId) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер може змінити аватарку' };
  if (!clan.avatar) return { error: 'Аватарки й так немає' };

  disposeAvatar(clan);
  clan.avatar = null;
  store.save();
  return { clan, avatar: avatarFor(clan) };
}

function disposeAvatar(clan) {
  if (clan?.avatar?.file) uploads.removeClanAvatar(clan.avatar.file);
}

/**
 * Подання аватарки — завжди непорожнє.
 *
 * Клан без завантаженої картинки отримує детерміновану заглушку з тегу
 * й кольору: ті самі вхідні дані дають той самий значок скрізь, і в
 * інтерфейсі ніколи не зʼявляється діра.
 */
function avatarFor(clan) {
  if (!clan) return null;
  const url = clan.avatar?.file ? uploads.clanAvatarUrl(clan.avatar.file) : null;
  return {
    url,
    version: url ? clan.avatar.version : null,
    uploaded: !!url,
    initials: clan.tag.slice(0, 2),
    color: clan.color,
    accent: fallbackAccent(clan.tag),
  };
}

/** FNV-1a по тегу: стабільний відтінок без зберігання зайвого поля. */
function fallbackAccent(tag) {
  let h = 2166136261;
  const s = String(tag || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hsl(${Math.abs(h) % 360} 58% 46%)`;
}

// ═══════════════════════════════════════════════════════════════
// РЕЙТИНГ І НАГОРОДИ
// ═══════════════════════════════════════════════════════════════

function addRating(clanId, delta) {
  const clan = getById(clanId);
  if (!clan) return null;
  clan.rating = Math.max(0, clan.rating + delta);
  store.save();
  return clan;
}

function grantCosmetic(clanId, cosmeticId) {
  const clan = getById(clanId);
  if (!clan) return null;
  if (!clan.cosmetics.includes(cosmeticId)) {
    clan.cosmetics.push(cosmeticId);
    store.save();
  }
  return clan;
}

/** Список id учасників — потрібен для роздачі нагород усьому складу. */
function memberIds(clanId) {
  const clan = getById(clanId);
  return clan ? clan.members.map((m) => m.id) : [];
}

// ═══════════════════════════════════════════════════════════════
// ПУБЛІЧНЕ ПОДАННЯ
// ═══════════════════════════════════════════════════════════════

function publicInvite(clan, invite) {
  const target = profiles.getById(invite.profileId);
  const by = profiles.getById(invite.invitedBy);
  return {
    id: invite.id,
    profileId: invite.profileId,
    name: target?.name || '—',
    code: invite.code,
    invitedBy: invite.invitedBy,
    invitedByName: by?.name || '—',
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
  };
}

function publicRequest(request) {
  const profile = profiles.getById(request.profileId);
  return {
    id: request.id,
    profileId: request.profileId,
    name: profile?.name || '—',
    rating: profile?.rating || 0,
    message: request.message || null,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
  };
}

/** Місце клану в загальній таблиці — щоб «рейтинг» не був числом без контексту. */
function clanStanding(clan) {
  const all = Object.values(store.get().clans);
  let rank = 1;
  for (const other of all) {
    if (other.id === clan.id) continue;
    const better = other.rating > clan.rating
      || (other.rating === clan.rating && other.members.length > clan.members.length);
    if (better) rank += 1;
  }
  const played = clan.eventsPlayed || 0;
  return {
    rating: clan.rating,
    rank,
    totalClans: all.length,
    eventsPlayed: played,
    eventsWon: clan.eventsWon || 0,
    winRate: played ? Math.round(((clan.eventsWon || 0) / played) * 100) : 0,
  };
}

function viewTier(clan, viewerId) {
  if (!viewerId) return VIEW_OUTSIDER;
  const role = roleOf(clan, viewerId);
  if (!role) return VIEW_OUTSIDER;
  return role === ROLE_LEADER || role === ROLE_OFFICER ? VIEW_MANAGER : VIEW_MEMBER;
}

/**
 * Клан очима конкретного глядача. Рівень доступу рахується тут і тільки
 * тут, з `viewerId`, — клієнт нічого не «вибирає».
 *
 * Сторонній  — візитівка: тег, назва, аватарка, колір, рейтинг, скільки
 *              людей, скільки подій і перемог. Більше нічого.
 * Учасник    — те саме плюс місце клану в таблиці, налаштування вступу
 *              і власне членство. Складу з чужими рейтингами, дат вступу
 *              й черг він не бачить: рядовому вони ні для чого, а разом
 *              вони — готовий список для переманювання людей.
 * Лідер і офіцери — усе, включно зі складом і чергами: саме вони
 *              запрошують, пускають і виганяють, а робити це наосліп
 *              неможливо.
 *

 * по собі: без `viewerId` подання завжди стороннє. Помилка конфігурації
 * має недодавати даних, а не роздавати їх.
 */
function publicClan(clan, { viewerId = null } = {}) {
  if (!clan) return null;
  ensureClanFields(clan);

  const tier = viewTier(clan, viewerId);
  const base = {
    id: clan.id,
    tag: clan.tag,
    name: clan.name,
    // Лишається у відповіді заради сумісності зі старими екранами;
    // обличчя клану — `avatar`, а емодзі чекає на реакції.
    emoji: clan.emoji,
    avatar: avatarFor(clan),
    color: clan.color,
    rating: clan.rating,
    memberCount: clan.members.length,
    maxMembers: MAX_MEMBERS,
    cosmetics: clan.cosmetics,
    eventsPlayed: clan.eventsPlayed,
    eventsWon: clan.eventsWon,
    viewerRole: tier === VIEW_OUTSIDER ? null : roleOf(clan, viewerId),
  };
  if (tier === VIEW_OUTSIDER) return base;

  const me = memberOf(clan, viewerId);
  const leader = profiles.getById(clan.leaderId);
  Object.assign(base, {
    createdAt: clan.createdAt,
    openJoin: clan.openJoin,
    leader: leader ? { id: leader.id, name: leader.name } : null,
    standing: clanStanding(clan),
    membership: me ? { role: me.role, joinedAt: me.joinedAt } : null,
    canManage: tier === VIEW_MANAGER,
    isLeader: clan.leaderId === viewerId,
  });
  if (tier !== VIEW_MANAGER) return base;

  if (pruneQueues(clan)) store.save();
  base.leaderId = clan.leaderId;
  base.members = clan.members
    .map((m) => {
      const p = profiles.getById(m.id);
      return {
        id: m.id,
        name: p?.name || '—',
        rating: p?.rating || 0,
        battlePixels: p?.battlePixels || 0,
        role: m.role,
        joinedAt: m.joinedAt,
      };
    })
    .sort((a, b) => {
      const order = { leader: 0, officer: 1, member: 2 };
      return order[a.role] - order[b.role] || b.rating - a.rating;
    });
  base.invites = clan.invites
    .map((i) => publicInvite(clan, i))
    .sort((a, b) => b.createdAt - a.createdAt);
  base.requests = clan.requests
    .map((r) => publicRequest(r))
    .sort((a, b) => b.createdAt - a.createdAt);
  return base;
}

/**
 * Таблиця кланів — завжди стороннє подання, навіть для власного клану:
 * це публічний рейтинг, а не картка клану. Заразом це рятує від
 * підрахунку місця для кожного рядка окремо.
 */
function listClans({ limit = 50 } = {}) {
  const db = store.get();
  return Object.values(db.clans)
    .sort((a, b) => b.rating - a.rating || b.members.length - a.members.length)
    .slice(0, limit)
    .map((c) => publicClan(c));
}

module.exports = {
  MAX_MEMBERS,
  INVITE_TTL_MS,
  ROLE_LEADER,
  ROLE_OFFICER,
  ROLE_MEMBER,
  VIEW_OUTSIDER,
  VIEW_MEMBER,
  VIEW_MANAGER,
  createClan,
  getById,
  getByTag,
  joinClan,
  requestJoin,
  leaveClan,
  setRole,
  kickMember,
  transferLeadership,
  setOpenJoin,
  inviteByFriendCode,
  revokeInvite,
  acceptInvite,
  declineInvite,
  listInvitesForProfile,
  approveRequest,
  rejectRequest,
  cancelJoinRequest,
  listRequestsForProfile,
  setAvatar,
  removeAvatar,
  avatarFor,
  addRating,
  grantCosmetic,
  memberIds,
  canManage,
  roleOf,
  publicClan,
  listClans,
  normalizeTag,
};
