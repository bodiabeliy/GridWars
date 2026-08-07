'use strict';
/**
 * Клани — соціальна одиниця режиму "Pixel Art Battle".
 *
 * Свідомо просто: тег для вступу, три ролі, ліміт складу.
 * Рейтинг клану накопичується з нагород за події.
 */

const { randomUUID } = require('crypto');
const store = require('./store');
const profiles = require('./profiles');

const MAX_MEMBERS = 200;
const TAG_RE = /^[A-Z0-9]{2,5}$/;

const ROLE_LEADER = 'leader';
const ROLE_OFFICER = 'officer';
const ROLE_MEMBER = 'member';

const EMOJI_POOL = ['🛡️', '⚔️', '🔥', '⭐', '🐉', '🦅', '🌊', '⚡', '🎯', '👑', '🧊', '🌙'];

function normalizeTag(tag) {
  return String(tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
}

function sanitizeClanName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 28) || 'Новий клан';
}

function createClan(leaderId, { name, tag, emoji, color }) {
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
    emoji: emoji || EMOJI_POOL[Math.floor(Math.random() * EMOJI_POOL.length)],
    color: /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#7c5cbf',
    leaderId,
    members: [{ id: leaderId, role: ROLE_LEADER, joinedAt: Date.now() }],
    rating: 0,
    cosmetics: [],
    eventsPlayed: 0,
    eventsWon: 0,
    createdAt: Date.now(),
  };

  db.clans[id] = clan;
  db.tagIndex[cleanTag] = id;
  leader.clanId = id;
  store.save();
  return { clan };
}

function getById(id) {
  return store.get().clans[id] || null;
}

function getByTag(tag) {
  const db = store.get();
  const id = db.tagIndex[normalizeTag(tag)];
  return id ? db.clans[id] || null : null;
}

function joinClan(profileId, tag) {
  const db = store.get();
  const profile = profiles.getById(profileId);
  if (!profile) return { error: 'Профіль не знайдено' };
  if (profile.clanId) return { error: 'Ти вже у клані' };

  const clan = getByTag(tag);
  if (!clan) return { error: 'Клан не знайдено' };
  if (clan.members.length >= MAX_MEMBERS) return { error: 'У клані немає вільних місць' };

  clan.members.push({ id: profileId, role: ROLE_MEMBER, joinedAt: Date.now() });
  profile.clanId = clan.id;
  store.save();
  return { clan };
}

function leaveClan(profileId) {
  const db = store.get();
  const profile = profiles.getById(profileId);
  if (!profile || !profile.clanId) return { error: 'Ти не у клані' };

  const clan = db.clans[profile.clanId];
  profile.clanId = null;
  if (!clan) {
    store.save();
    return { ok: true };
  }

  clan.members = clan.members.filter((m) => m.id !== profileId);

  if (clan.members.length === 0) {
    // Порожній клан розпускається, тег звільняється.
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

function setRole(actorId, targetId, role) {
  const clan = getById(profiles.getById(actorId)?.clanId);
  if (!clan) return { error: 'Ти не у клані' };
  if (clan.leaderId !== actorId) return { error: 'Лише лідер може змінювати ролі' };
  if (![ROLE_OFFICER, ROLE_MEMBER].includes(role)) return { error: 'Невідома роль' };
  const member = clan.members.find((m) => m.id === targetId);
  if (!member) return { error: 'Учасника не знайдено' };
  if (member.id === clan.leaderId) return { error: 'Не можна змінити роль лідера' };
  member.role = role;
  store.save();
  return { clan };
}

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

function publicClan(clan, { withMembers = false } = {}) {
  if (!clan) return null;
  const base = {
    id: clan.id,
    tag: clan.tag,
    name: clan.name,
    emoji: clan.emoji,
    color: clan.color,
    rating: clan.rating,
    memberCount: clan.members.length,
    cosmetics: clan.cosmetics,
    eventsPlayed: clan.eventsPlayed,
    eventsWon: clan.eventsWon,
    leaderId: clan.leaderId,
  };
  if (withMembers) {
    base.members = clan.members
      .map((m) => {
        const p = profiles.getById(m.id);
        return {
          id: m.id,
          name: p?.name || '—',
          rating: p?.rating || 0,
          role: m.role,
          joinedAt: m.joinedAt,
        };
      })
      .sort((a, b) => {
        const order = { leader: 0, officer: 1, member: 2 };
        return order[a.role] - order[b.role] || b.rating - a.rating;
      });
  }
  return base;
}

function listClans({ limit = 50 } = {}) {
  const db = store.get();
  return Object.values(db.clans)
    .sort((a, b) => b.rating - a.rating || b.members.length - a.members.length)
    .slice(0, limit)
    .map((c) => publicClan(c));
}

module.exports = {
  MAX_MEMBERS,
  ROLE_LEADER,
  ROLE_OFFICER,
  ROLE_MEMBER,
  createClan,
  getById,
  getByTag,
  joinClan,
  leaveClan,
  setRole,
  addRating,
  grantCosmetic,
  memberIds,
  publicClan,
  listClans,
  normalizeTag,
};
