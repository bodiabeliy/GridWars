'use strict';
/**
 * Тести завантажувача .env.
 *
 * Мережа не потрібна. Особлива увага до Windows: саме там файл
 * найчастіше створюють у редакторі, який додає BOM і CRLF, — і саме
 * там мовчазна відмова читати .env найболючіша.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, loadEnv, describe: describeEnv } = require('../src/env');

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fail++;
    failures.push({ name, err });
    console.log(`  ❌ ${name}\n     ${err.message}`);
  }
}
function section(t) {
  console.log(`\n\x1b[1m${t}\x1b[0m`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'plosha-env-'));
function writeEnv(content, name = '.env') {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, content);
  return file;
}

// ═══════════════════════════════════════════════════════════════
section('Розбір');

test('простий key=value', () => {
  const r = parse('FOO=bar\nBAZ=qux');
  assert.deepStrictEqual(r, { FOO: 'bar', BAZ: 'qux' });
});

test('пробіли навколо знака рівності', () => {
  assert.strictEqual(parse('FOO = bar').FOO, 'bar');
  assert.strictEqual(parse('  FOO=bar  ').FOO, 'bar');
});

test('коментарі й порожні рядки ігноруються', () => {
  const r = parse('# коментар\n\nFOO=bar\n   # ще один\nBAZ=qux\n');
  assert.deepStrictEqual(r, { FOO: 'bar', BAZ: 'qux' });
});

test('коментар після значення відрізається', () => {
  assert.strictEqual(parse('FOO=bar # пояснення').FOO, 'bar');
});

test('решітка всередині значення зберігається', () => {
  // Інакше пароль виду pass#word мовчки обрізався б.
  assert.strictEqual(parse('PW=pass#word').PW, 'pass#word');
  assert.strictEqual(parse('PW="pass # word"').PW, 'pass # word');
});

test('лапки знімаються', () => {
  assert.strictEqual(parse('A="hello world"').A, 'hello world');
  assert.strictEqual(parse("B='hello world'").B, 'hello world');
});

test('екранування працює лише в подвійних лапках', () => {
  assert.strictEqual(parse('A="рядок\\nдругий"').A, 'рядок\nдругий');
  assert.strictEqual(parse("B='рядок\\nдругий'").B, 'рядок\\nдругий');
});

test('префікс export підтримується', () => {
  assert.strictEqual(parse('export FOO=bar').FOO, 'bar');
});

test('порожнє значення допустиме', () => {
  assert.strictEqual(parse('FOO=').FOO, '');
});

test('рядки без знака рівності пропускаються', () => {
  const r = parse('ЦеПростоТекст\nFOO=bar');
  assert.deepStrictEqual(r, { FOO: 'bar' });
});

test('некоректні імена ключів пропускаються', () => {
  const r = parse('1FOO=bar\nFO-O=bar\nOK_1=yes');
  assert.deepStrictEqual(r, { OK_1: 'yes' });
});

// ═══════════════════════════════════════════════════════════════
section('Windows: CRLF і BOM');

test('CRLF-переноси розбираються', () => {
  const r = parse('FOO=bar\r\nBAZ=qux\r\n');
  assert.deepStrictEqual(r, { FOO: 'bar', BAZ: 'qux' });
});

test('значення не тягне за собою \\r', () => {
  // Класична пастка: PLOSHA_TRUST_PROXY="1\r" не дорівнює "1",
  // і порівняння в коді мовчки провалюється.
  assert.strictEqual(parse('PLOSHA_TRUST_PROXY=1\r\n').PLOSHA_TRUST_PROXY, '1');
});

test('BOM на початку файлу не ламає перший ключ', () => {
  // Блокнот і частина редакторів додають BOM. Без його зняття перший
  // ключ читався б як "﻿PLOSHA_ADMIN_EMAILS" і ніколи не збігся б.
  const r = parse('﻿PLOSHA_ADMIN_EMAILS=boss@example.com\r\nPORT=3000');
  assert.strictEqual(r.PLOSHA_ADMIN_EMAILS, 'boss@example.com');
  assert.strictEqual(r.PORT, '3000');
});

test('файл із BOM і CRLF повністю застосовується', () => {
  const file = writeEnv('﻿A_ONE=1\r\nA_TWO=два\r\n', '.env.win');
  const before = { ...process.env };
  const res = loadEnv({ dir: TMP, file: '.env.win' });
  assert.strictEqual(process.env.A_ONE, '1');
  assert.strictEqual(process.env.A_TWO, 'два');
  assert.ok(res.applied.includes('A_ONE'));
  delete process.env.A_ONE;
  delete process.env.A_TWO;
  Object.assign(process.env, before);
  fs.unlinkSync(file);
});

// ═══════════════════════════════════════════════════════════════
section('Застосування до process.env');

test('відсутній файл — не помилка', () => {
  const res = loadEnv({ dir: TMP, file: '.env.nonexistent' });
  assert.strictEqual(res.file, null);
  assert.deepStrictEqual(res.applied, []);
});

test('справжнє оточення сильніше за файл', () => {
  // `PORT=4000 npm start` мусить перебивати PORT із .env, інакше
  // налагодження перетворюється на здогадки.
  writeEnv('E_PRIORITY=fromFile', '.env.prio');
  process.env.E_PRIORITY = 'fromShell';
  const res = loadEnv({ dir: TMP, file: '.env.prio' });
  assert.strictEqual(process.env.E_PRIORITY, 'fromShell');
  assert.ok(res.overridden.includes('E_PRIORITY'));
  assert.ok(!res.applied.includes('E_PRIORITY'));
  delete process.env.E_PRIORITY;
});

test('звіт містить шлях і перелік застосованого', () => {
  writeEnv('E_REPORT_A=1\nE_REPORT_B=2', '.env.report');
  const res = loadEnv({ dir: TMP, file: '.env.report' });
  assert.ok(res.file.endsWith('.env.report'));
  assert.deepStrictEqual(res.applied.sort(), ['E_REPORT_A', 'E_REPORT_B']);
  assert.match(describeEnv(res), /2 змінних/);
  delete process.env.E_REPORT_A;
  delete process.env.E_REPORT_B;
});

test('опис відсутнього файлу — null', () => {
  assert.strictEqual(describeEnv({ file: null, applied: [], overridden: [] }), null);
});

// ═══════════════════════════════════════════════════════════════
section('Справжні змінні проєкту');

test('файл із задачі користувача читається повністю', () => {
  // Рівно той вміст, який не спрацював: три змінні, CRLF, пробіл
  // у кінці рядка.
  writeEnv(
    'PLOSHA_ADMIN_EMAILS=boss@example.com\r\n'
    + 'PLOSHA_TRUST_PROXY=1 \r\n'
    + 'PLOSHA_REGISTER_LIMIT=300\r\n',
    '.env.user'
  );
  ['PLOSHA_ADMIN_EMAILS', 'PLOSHA_TRUST_PROXY', 'PLOSHA_REGISTER_LIMIT']
    .forEach((k) => delete process.env[k]);

  loadEnv({ dir: TMP, file: '.env.user' });
  assert.strictEqual(process.env.PLOSHA_ADMIN_EMAILS, 'boss@example.com');
  assert.strictEqual(process.env.PLOSHA_TRUST_PROXY, '1');
  assert.strictEqual(process.env.PLOSHA_REGISTER_LIMIT, '300');

  // І головне — адмінка справді вмикається від цього.
  const admin = require('../src/admin');
  assert.ok(admin.adminConfigured(), 'адмінка лишилась вимкненою');
  assert.ok(admin.adminEmails().includes('boss@example.com'),
    'адреса зі змінної не потрапила до списку');

  ['PLOSHA_ADMIN_EMAILS', 'PLOSHA_TRUST_PROXY', 'PLOSHA_REGISTER_LIMIT']
    .forEach((k) => delete process.env[k]);
});

test('список адміністраторів через кому', () => {
  process.env.PLOSHA_ADMIN_EMAILS = 'a@x.com, b@y.com ,C@Z.com';
  // Порожній PLOSHA_ADMIN_EMAIL вимикає початкового адміна, тож у списку
  // лишається рівно те, що задали через кому.
  process.env.PLOSHA_ADMIN_EMAIL = '';
  const admin = require('../src/admin');
  assert.deepStrictEqual(admin.adminEmails(), ['a@x.com', 'b@y.com', 'c@z.com']);
  delete process.env.PLOSHA_ADMIN_EMAILS;
  delete process.env.PLOSHA_ADMIN_EMAIL;
});

test('початковий адмін завжди в списку адміністраторів', () => {
  // Це і є заміна підтвердженню пошти: адреса адміна зайнята сервером
  // ще до першого гравця, а зареєструватися на неї не дає auth.register().
  delete process.env.PLOSHA_ADMIN_EMAILS;
  const admin = require('../src/admin');
  assert.deepStrictEqual(admin.adminEmails(), ['admin@gmail.com']);
  assert.ok(admin.adminConfigured(), 'адмінка має працювати без PLOSHA_ADMIN_EMAILS');
  assert.ok(admin.isAdminEmail('ADMIN@Gmail.com'), 'перевірка має бути нечутлива до регістру');
  assert.ok(!admin.isAdminEmail('hacker@example.com'));

  // Свій список і початковий адмін співіснують, без дублювання.
  process.env.PLOSHA_ADMIN_EMAILS = 'boss@corp.com, admin@gmail.com';
  assert.deepStrictEqual(admin.adminEmails(), ['boss@corp.com', 'admin@gmail.com']);
  delete process.env.PLOSHA_ADMIN_EMAILS;
});

test('.env.example є і розбирається без помилок', () => {
  const example = path.join(__dirname, '..', '.env.example');
  assert.ok(fs.existsSync(example), 'немає .env.example');
  const raw = fs.readFileSync(example, 'utf8');
  const parsed = parse(raw);
  assert.ok(parsed.PORT, 'у прикладі немає PORT');
  // PLOSHA_ADMIN_EMAILS свідомо закоментований: активне значення
  // РЕЗЕРВУЄ адресу, і зразкова boss@example.com стала б назавжди
  // недоступною для реєстрації. Але задокументованим ключ лишатись має.
  assert.match(raw, /PLOSHA_ADMIN_EMAILS=/, 'у прикладі не згадано PLOSHA_ADMIN_EMAILS');
  assert.match(raw, /PLOSHA_ADMIN_PASSWORD=/, 'у прикладі не згадано PLOSHA_ADMIN_PASSWORD');
  // Без SMTP пошта більше нікуди не надсилається — змінних бути не має.
  assert.ok(!/PLOSHA_SMTP_/.test(raw), 'у прикладі лишились змінні SMTP');
});

test('.env виключено з git', () => {
  const ignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  assert.match(ignore, /^\.env$/m, '.env може потрапити в репозиторій');
});

// ═══════════════════════════════════════════════════════════════
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\n${'─'.repeat(56)}`);
console.log(`\x1b[1mПідсумок .env:\x1b[0m ${pass} пройдено, ${fail} провалено`);
if (fail > 0) {
  failures.forEach((f) => console.log(`  • ${f.name}\n    ${f.err.stack.split('\n')[0]}`));
  process.exit(1);
}
console.log('\x1b[32mВсе гаразд ✅\x1b[0m');
