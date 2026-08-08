'use strict';
/**
 * Детермінований генератор псевдовипадкових чисел.
 *
 * Це фундамент режиму "Щоденний виклик": усі гравці світу мають отримати
 * ідентичне поле, ідентичні бонусні зони та ідентичну послідовність кидків.
 * Math.random() для цього не годиться — потрібен відтворюваний потік,
 * який залежить лише від ключа (наприклад "daily:2026-08-02").
 *
 * Той самий ключ -> та сама гра, на будь-якому сервері, у будь-який момент.
 */

/** xfnv1a: стабільний 32-бітний хеш рядка. */
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: швидкий PRNG з періодом 2^32, достатній для генерації рівнів. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Обгортка з зручними методами. Створюється з рядкового ключа,
 * тому виклик createRng('daily:2026-08-02') завжди дає однакову послідовність.
 */
class Rng {
  constructor(key) {
    this.key = String(key);
    this.seed = hashSeed(this.key);
    this._next = mulberry32(this.seed);
  }

  /** [0, 1) */
  float() {
    return this._next();
  }

  /** Ціле в [min, max] включно. */
  int(min, max) {
    return min + Math.floor(this._next() * (max - min + 1));
  }

  /** true з імовірністю p. */
  chance(p) {
    return this._next() < p;
  }

  /** Випадковий елемент масиву. */
  pick(arr) {
    return arr[Math.floor(this._next() * arr.length)];
  }

  /** Перемішування Фішера–Йейтса (не мутує вхідний масив). */
  shuffle(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this._next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /** Вибір за вагами: pickWeighted([['a',3],['b',1]]) */
  pickWeighted(pairs) {
    const total = pairs.reduce((s, [, w]) => s + w, 0);
    let roll = this._next() * total;
    for (const [value, weight] of pairs) {
      roll -= weight;
      if (roll <= 0) return value;
    }
    return pairs[pairs.length - 1][0];
  }
}

function createRng(key) {
  return new Rng(key);
}

/** Ключ доби у UTC — щоб "сьогодні" було однакове для Києва, Токіо й Нью-Йорка. */
function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

/** Порядковий номер UTC-доби від епохи — зручно для стріків і "вчора". */
function utcDayNumber(date = new Date()) {
  return Math.floor(date.getTime() / 86400000);
}

/** Ключ ISO-тижня у UTC: 2026-W31 */
function utcWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Ключ місяця у UTC: 2026-08 */
function utcMonthKey(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

module.exports = {
  Rng,
  createRng,
  hashSeed,
  mulberry32,
  utcDayKey,
  utcDayNumber,
  utcWeekKey,
  utcMonthKey,
};
