'use strict';
/**
 * ЗАВАНТАЖЕННЯ .env
 *
 * Node не читає файл .env сам собою — це поширене непорозуміння, бо
 * майже кожен фреймворк робить це за тебе. Без такого завантажувача
 * створений вручну .env просто ігнорується, і сервер стартує з
 * налаштуваннями за замовчуванням, ніяк про це не повідомляючи.
 *
 * ── ЧОМУ НЕ dotenv ───────────────────────────────────────────────
 * Він був би цілком доречним, і перехід на нього — заміна одного
 * виклику. Але завдання тут вузьке: прочитати простий key=value файл
 * на старті. Проєкт свідомо тримає три залежності (express, ws,
 * i18next), і додавати четверту заради сорока рядків парсера — гірший
 * обмін, ніж тримати ці сорок рядків у себе. Заразом це дає контроль
 * над двома важливими деталями: справжнє оточення завжди сильніше за
 * файл, і видно, звідки взялося кожне значення.
 *
 * ── ПОРЯДОК ВАЖЛИВИЙ ─────────────────────────────────────────────
 * П'ять модулів читають process.env на етапі завантаження (store,
 * auth, rating…). Тому loadEnv() має відпрацювати ДО першого require
 * цих модулів — тобто найпершим рядком точки входу.
 */

const fs = require('fs');
const path = require('path');

/**
 * Розбирає вміст .env.
 *
 * Підтримує: коментарі (# на початку рядка й після значення),
 * префікс `export`, лапки одинарні й подвійні, порожні значення,
 * багаторядкові значення в подвійних лапках.
 *
 * Окремо враховано Windows: CRLF-переноси й BOM, який додають
 * блокнот і деякі редактори. Без цього перше значення у файлі
 * зчитувалося б із невидимим символом на початку ключа й ніколи
 * не збігалося б із очікуваним іменем змінної.
 */
function parse(source) {
  const out = {};
  const text = String(source).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();

    const eq = line.indexOf('=');
    if (eq < 0) continue;

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();

    // Багаторядкове значення в подвійних лапках: збираємо, доки не
    // зустрінемо закривальну лапку.
    if (value.startsWith('"') && !/[^\\]"$/.test(value.slice(1)) && value.length < 2) {
      const chunks = [value.slice(1)];
      while (++i < lines.length) {
        const next = lines[i];
        if (next.trimEnd().endsWith('"')) {
          chunks.push(next.trimEnd().slice(0, -1));
          break;
        }
        chunks.push(next);
      }
      out[key] = chunks.join('\n').replace(/\\n/g, '\n');
      continue;
    }

    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      // Екранування діє лише в подвійних лапках — як у POSIX-оболонках.
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      // Коментар після значення відрізаємо лише в незакавиченому вигляді,
      // інакше зіпсували б пароль на кшталт  pass#word.
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }

    out[key] = value;
  }
  return out;
}

/**
 * Читає .env і застосовує його до process.env.
 *
 * Справжнє оточення має пріоритет над файлом: `PORT=4000 npm start`
 * мусить перебивати PORT із .env, інакше налагодження перетворюється
 * на здогадки. Саме так поводяться всі поширені завантажувачі.
 *
 * @param {object} opts
 * @param {string} opts.dir  де шукати (типово — корінь проєкту)
 * @param {string} opts.file імʼя файлу (типово `.env`)
 * @returns {{file:string|null, applied:string[], overridden:string[]}}
 */
function loadEnv({ dir = path.join(__dirname, '..'), file = '.env' } = {}) {
  const full = path.isAbsolute(file) ? file : path.join(dir, file);
  const result = { file: null, applied: [], overridden: [] };

  let raw;
  try {
    raw = fs.readFileSync(full, 'utf8');
  } catch {
    return result; // файлу немає — це нормальний, а не помилковий стан
  }

  result.file = full;
  const parsed = parse(raw);
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] !== undefined) {
      result.overridden.push(key);
      continue;
    }
    process.env[key] = value;
    result.applied.push(key);
  }
  return result;
}

/** Короткий рядок для логу старту — щоб джерело налаштувань було видно одразу. */
function describe(result) {
  if (!result.file) return null;
  const parts = [`${path.basename(result.file)}: ${result.applied.length} змінних`];
  if (result.overridden.length) {
    parts.push(`${result.overridden.length} перекрито оточенням (${result.overridden.join(', ')})`);
  }
  return parts.join(' · ');
}

module.exports = { loadEnv, parse, describe };
