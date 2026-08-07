'use strict';
/**
 * Збирає автономну сторінку-демо експорту таймлапсу.
 *
 * Усередину кладе реальну згенеровану картинку й правдоподібний журнал
 * мазків (імітація роботи клану), а також справжній код із
 * public/js/videoExport.js — щоб можна було натиснути кнопку й отримати
 * той самий файл, що й у грі, не піднімаючи сервер.
 */

process.env.PLOSHA_DATA_DIR = '/tmp/plosha-export-demo';

const fs = require('fs');
const path = require('path');
const { generatePixelArt } = require('../src/pixelArt');
const { createRng } = require('../src/rng');

const SIZE = 32;
const art = generatePixelArt('demo:export', { size: SIZE });
const rng = createRng('export-demo-log');

// ── Імітуємо клан із 12 людей, які відтворюють картинку прямокутниками
//    з кубиків: спершу великі області, потім дрібні доробки. Саме так
//    виглядає справжній журнал, тому таймлапс вийде правдоподібним.
const NAMES = ['Аня', 'Борис', 'Влад', 'Галя', 'Дана', 'Женя',
  'Ігор', 'Катя', 'Леся', 'Максим', 'Ніна', 'Олег'];
const contributorTotals = new Map(NAMES.map((n) => [n, { placements: 0, gain: 0 }]));

const canvas = new Int16Array(SIZE * SIZE).fill(-1);
const log = [];
let t = 0;

function correctCount() {
  let n = 0;
  for (let i = 0; i < art.pixels.length; i++) {
    if (art.pixels[i] !== -1 && canvas[i] === art.pixels[i]) n++;
  }
  return n;
}

/**
 * Найкращий прямокутник w×h одного кольору — те саме, що робить гравець.
 *
 * Рахуємо ЧИСТИЙ приріст: скільки клітинок стане вірними мінус скільки
 * вірних зіпсуємо. Без віднімання втрат симуляція починає ходити по колу,
 * перефарбовуючи вже готові місця, і журнал розпухає в рази.
 */
function bestPlacement(w, h) {
  let best = null;
  let bestNet = 0;
  for (let r = 0; r + h <= SIZE; r++) {
    for (let c = 0; c + w <= SIZE; c++) {
      const gains = new Map();  // колір -> скільки стане вірними
      let correctInside = 0;    // скільки вірних уже є в цьому прямокутнику
      const correctByColor = new Map();

      for (let dr = 0; dr < h; dr++) {
        for (let dc = 0; dc < w; dc++) {
          const i = (r + dr) * SIZE + (c + dc);
          const target = art.pixels[i];
          if (target === -1) continue;
          if (canvas[i] === target) {
            correctInside++;
            correctByColor.set(target, (correctByColor.get(target) || 0) + 1);
          } else {
            gains.set(target, (gains.get(target) || 0) + 1);
          }
        }
      }

      for (const [color, gain] of gains) {
        // Зіпсуємо всі вірні клітинки, чий колір не збігається з нашим.
        const broken = correctInside - (correctByColor.get(color) || 0);
        const net = gain - broken;
        if (net > bestNet) {
          bestNet = net;
          best = { r, c, w, h, color };
        }
      }
    }
  }
  return best;
}

// Спадні розміри: спочатку 6×6 і 5×5, під кінець — 1×1 доробки.
const phases = [
  [[6, 6], [6, 5], [5, 5], [5, 4]],
  [[4, 4], [4, 3], [3, 3]],
  [[3, 2], [2, 2], [2, 1]],
  [[1, 1]],
];

let guard = 0;
for (const sizes of phases) {
  let stalled = 0;
  while (stalled < sizes.length * 3 && guard++ < 1200) {
    const [w, h] = rng.pick(sizes);
    const move = bestPlacement(w, h);
    if (!move) {
      stalled++;
      continue;
    }
    stalled = 0;
    let gain = 0;
    for (let dr = 0; dr < move.h; dr++) {
      for (let dc = 0; dc < move.w; dc++) {
        const i = (move.r + dr) * SIZE + (move.c + dc);
        const target = art.pixels[i];
        const wasCorrect = target !== -1 && canvas[i] === target;
        canvas[i] = move.color;
        const nowCorrect = target !== -1 && canvas[i] === target;
        if (!wasCorrect && nowCorrect) gain++;
      }
    }
    // Час між мазками нерівномірний: люди приходять і йдуть, тому
    // проміжки від пів хвилини до чверті години — саме так виглядає
    // справжня кланова подія, розтягнута на пів дня.
    t += rng.int(30000, 900000);
    const who = rng.pick(NAMES);
    const stat = contributorTotals.get(who);
    stat.placements++;
    stat.gain += gain;
    log.push({ t, p: who, r: move.r, c: move.c, w: move.w, h: move.h, ci: move.color });
  }
}

const correct = correctCount();
const painted = canvas.reduce((n, v) => n + (v !== -1 ? 1 : 0), 0);

const timelapse = {
  eventId: 'weekly:demo',
  periodLabel: 'Тижнева',
  periodKey: '2026-W31',
  size: SIZE,
  palette: art.palette,
  targetName: art.name,
  targetPixels: Array.from(art.pixels),
  clan: { tag: 'FOX', name: 'Піксельні лиси', emoji: '🦊', color: '#fb923c' },
  durationMs: t,
  log,
  finalStats: {
    correct,
    painted,
    wrong: painted - correct,
    targetCells: art.filledCount,
    accuracy: correct / art.filledCount,
    purity: painted ? correct / painted : 0,
  },
  contributors: [...contributorTotals.entries()]
    .map(([name, s]) => ({ id: name, name, ...s }))
    .filter((c) => c.placements > 0)
    .sort((a, b) => b.gain - a.gain),
};

// Вбудовуємо справжній модуль експорту, знявши ESM-експорти: усередині
// videoExport.js немає жодного import, тому після цього код виконується
// як звичайний скрипт, і сторінка лишається автономним файлом.
const exportSrc = fs
  .readFileSync(path.join(__dirname, '..', 'public', 'js', 'videoExport.js'), 'utf8')
  .replace(/^export\s+/gm, '');

const html = `<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Площа — експорт таймлапсу</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Unbounded:wght@400;700;900&family=Inter:wght@400;500;600;700&display=swap');
:root{--bg:#0f0e17;--surface:#1a1928;--border:#2e2c45;--border-hi:#423f63;--p1:#e94560;
--p2:#00c2a8;--neutral:#a8a4c8;--dim:#6f6b94;--white:#f0eeff;--accent:#7c5cbf;
--green:#34d399;--gold:#ffd700;--mine:#ff4d4d;}
*{box-sizing:border-box;margin:0;padding:0;}
body{background:var(--bg);color:var(--white);font-family:'Inter',sans-serif;min-height:100vh;padding:22px 5% 50px;}
body::before{content:'';position:fixed;inset:0;pointer-events:none;background:
radial-gradient(900px 500px at 15% -5%,rgba(124,92,191,.16),transparent 65%),
radial-gradient(700px 420px at 85% 0%,rgba(0,194,168,.1),transparent 60%);}
.wrap{position:relative;max-width:1100px;margin:0 auto;}
h1{font-family:'Unbounded',sans-serif;font-size:1.45rem;font-weight:900;
background:linear-gradient(135deg,var(--p1),var(--p2));-webkit-background-clip:text;
background-clip:text;-webkit-text-fill-color:transparent;}
.sub{font-size:.78rem;color:var(--neutral);margin-top:4px;}
.banner{background:linear-gradient(135deg,rgba(124,92,191,.18),rgba(0,194,168,.1));
border:1px solid var(--border-hi);border-radius:14px;padding:13px 16px;font-size:.78rem;
color:var(--neutral);line-height:1.6;margin:16px 0;}
.banner b{color:var(--white);}
.panel{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:16px;margin-bottom:14px;}
.panel-title{font-size:.62rem;color:var(--dim);text-transform:uppercase;letter-spacing:.09em;margin-bottom:11px;}
.btn{font-family:'Unbounded',sans-serif;font-size:.7rem;font-weight:700;border:none;
border-radius:10px;cursor:pointer;padding:10px 16px;color:#fff;transition:opacity .15s,transform .1s;}
.btn:hover{opacity:.87;}.btn:active{transform:scale(.96);}.btn:disabled{opacity:.35;cursor:not-allowed;}
.btn-primary{background:linear-gradient(135deg,var(--p1),var(--accent));}
.btn-ghost{background:#21203a;color:var(--neutral);}
.row{display:flex;gap:9px;flex-wrap:wrap;align-items:center;}
select{background:var(--bg);border:1px solid var(--border);border-radius:8px;color:var(--white);
font-family:'Inter',sans-serif;font-size:.8rem;padding:9px 11px;outline:none;}
.bar{flex:1;min-width:150px;height:6px;background:var(--bg);border:1px solid var(--border);
border-radius:999px;overflow:hidden;}
.bar-fill{height:100%;width:0%;background:linear-gradient(90deg,var(--p1),var(--accent));
border-radius:999px;transition:width .2s linear;}
.status{font-size:.74rem;color:var(--neutral);}
.status.rec{color:var(--mine);}.status.done{color:var(--green);}
.rec-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--mine);
margin-right:6px;animation:p 1s ease-in-out infinite;}
@keyframes p{0%,100%{opacity:.3}50%{opacity:1}}
.frames{display:grid;grid-template-columns:1fr;gap:14px;}
@media(min-width:860px){.frames{grid-template-columns:repeat(3,1fr);}}
.frame{background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:10px;}
.frame canvas{width:100%;height:auto;display:block;border-radius:8px;}
.frame-label{font-size:.64rem;color:var(--dim);text-transform:uppercase;letter-spacing:.08em;
margin-bottom:8px;text-align:center;}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:9px;}
.stat{background:var(--bg);border:1px solid var(--border);border-radius:9px;padding:9px 11px;}
.stat-label{font-size:.56rem;color:var(--dim);text-transform:uppercase;letter-spacing:.06em;}
.stat-value{font-family:'Unbounded',sans-serif;font-size:1.05rem;font-weight:900;margin-top:2px;}
.stat-value.good{color:var(--green);}
.note{font-size:.72rem;color:var(--dim);line-height:1.55;}
</style>
</head>
<body>
<div class="wrap">
  <h1>ПЛОЩА · ЕКСПОРТ ТАЙМЛАПСУ</h1>
  <div class="sub">Той самий код, що в грі — <code>public/js/videoExport.js</code></div>

  <div class="banner">
    <b>Демо експорту.</b> Усередині — справжня згенерована картинка 32×32 і правдоподібний
    журнал на ${log.length} мазків від 12 «учасників». Три кадри нижче — це те, що
    записується у файл: титри, побудова, фінальне порівняння. Натисни
    <b>Записати відео</b>, щоб отримати справжній файл.
    Запис іде в реальному часі, тому 10-секундний ролик пишеться близько 14 секунд.
  </div>

  <div class="panel">
    <div class="panel-title">Записати файл</div>
    <div class="row">
      <button class="btn btn-primary" id="rec">🎬 Записати відео</button>
      <select id="dur"><option value="8">8 с</option><option value="10" selected>10 с</option><option value="20">20 с</option></select>
      <select id="res"><option value="540">540×540</option><option value="720" selected>720×720</option><option value="1080">1080×1080</option></select>
      <button class="btn btn-ghost" id="frame">🖼 Тільки кадр PNG</button>
    </div>
    <div class="row" style="margin-top:12px">
      <div class="bar"><div class="bar-fill" id="bar"></div></div>
      <span class="status" id="status">Готово до запису.</span>
    </div>
    <div class="note" style="margin-top:10px" id="support"></div>
  </div>

  <div class="panel">
    <div class="panel-title">Кадри, які потрапляють у відео</div>
    <div class="frames">
      <div class="frame"><div class="frame-label">Титри</div><canvas id="f-intro" width="540" height="540"></canvas></div>
      <div class="frame"><div class="frame-label">Побудова (60%)</div><canvas id="f-build" width="540" height="540"></canvas></div>
      <div class="frame"><div class="frame-label">Фінал</div><canvas id="f-outro" width="540" height="540"></canvas></div>
    </div>
  </div>

  <div class="panel">
    <div class="panel-title">Дані таймлапсу</div>
    <div class="stat-grid">
      <div class="stat"><div class="stat-label">Мазків</div><div class="stat-value">${log.length}</div></div>
      <div class="stat"><div class="stat-label">Учасників</div><div class="stat-value">${timelapse.contributors.length}</div></div>
      <div class="stat"><div class="stat-label">Точність</div><div class="stat-value good">${Math.round(timelapse.finalStats.accuracy * 100)}%</div></div>
      <div class="stat"><div class="stat-label">Полотно</div><div class="stat-value">${SIZE}×${SIZE}</div></div>
      <div class="stat"><div class="stat-label">Кольорів</div><div class="stat-value">${art.palette.length}</div></div>
      <div class="stat"><div class="stat-label">Подія тривала</div><div class="stat-value">${Math.round(t / 3600000)}г</div></div>
    </div>
  </div>
</div>

<script>
const TIMELAPSE = ${JSON.stringify(timelapse)};

${exportSrc}

// ── Прев'ю трьох ключових кадрів. Малюємо тими самими функціями, що й
//    у записі, тому побачене тут гарантовано збігається з файлом.
function previewFrames() {
  const build = (id, fn) => {
    const cv = document.getElementById(id);
    const ctx = cv.getContext('2d');
    fn(ctx, cv.width, cv.height);
  };

  build('f-intro', (ctx, W, H) => drawIntro(ctx, W, H, TIMELAPSE, INTRO_MS));

  const partial = new Int16Array(TIMELAPSE.size * TIMELAPSE.size).fill(-1);
  const cut = Math.floor(TIMELAPSE.log.length * 0.6);
  for (let i = 0; i < cut; i++) {
    const s = TIMELAPSE.log[i];
    for (let dr = 0; dr < s.h; dr++) {
      for (let dc = 0; dc < s.w; dc++) {
        partial[(s.r + dr) * TIMELAPSE.size + (s.c + dc)] = s.ci;
      }
    }
  }
  build('f-build', (ctx, W, H) => drawBuild(ctx, W, H, TIMELAPSE, 0.6, partial, cut));

  const full = new Int16Array(TIMELAPSE.size * TIMELAPSE.size).fill(-1);
  for (const s of TIMELAPSE.log) {
    for (let dr = 0; dr < s.h; dr++) {
      for (let dc = 0; dc < s.w; dc++) {
        full[(s.r + dr) * TIMELAPSE.size + (s.c + dc)] = s.ci;
      }
    }
  }
  build('f-outro', (ctx, W, H) => drawOutro(ctx, W, H, TIMELAPSE, full, OUTRO_MS));
}

if (document.fonts?.ready) document.fonts.ready.then(previewFrames);
else previewFrames();

// ── Кнопки
const el = (id) => document.getElementById(id);
const setStatus = (text, kind = '') => {
  el('status').className = 'status' + (kind ? ' ' + kind : '');
  el('status').innerHTML = kind === 'rec' ? '<span class="rec-dot"></span>' + text : text;
};

el('support').textContent = isExportSupported()
  ? 'Браузер підтримує запис із полотна.'
  : 'Цей браузер не підтримує MediaRecorder із canvas — доступний лише кадр PNG.';
if (!isExportSupported()) el('rec').disabled = true;

el('rec').onclick = async () => {
  const durationSec = Number(el('dur').value);
  const resolution = Number(el('res').value);
  const totalSec = durationSec + 4;
  el('rec').disabled = true;
  el('frame').disabled = true;
  setStatus('Запис ' + totalSec + ' с у реальному часі…', 'rec');
  const labels = { intro: 'Титри', build: 'Малюємо', outro: 'Фінал' };
  try {
    const result = await recordTimelapse({
      data: TIMELAPSE, durationSec, resolution,
      onProgress: (phase, p) => {
        const w = { intro: [0, 1.6 / totalSec], build: [1.6 / totalSec, durationSec / totalSec],
                    outro: [(1.6 + durationSec) / totalSec, 2.6 / totalSec] };
        const [base, span] = w[phase] || [0, 1];
        const pct = Math.min(100, (base + span * p) * 100);
        el('bar').style.width = pct + '%';
        setStatus(labels[phase] + ' — ' + Math.round(pct) + '%', 'rec');
      },
    });
    const name = suggestFilename(TIMELAPSE, result.extension);
    downloadBlob(result.blob, name);
    el('bar').style.width = '100%';
    setStatus('Готово: ' + name + ' · ' + (result.blob.size / 1048576).toFixed(1) + ' МБ', 'done');
  } catch (err) {
    setStatus(err.message || 'Помилка запису');
    el('bar').style.width = '0%';
  } finally {
    el('rec').disabled = !isExportSupported();
    el('frame').disabled = false;
  }
};

el('frame').onclick = async () => {
  el('frame').disabled = true;
  setStatus('Готуємо кадр…');
  try {
    const result = await exportFinalFrame({ data: TIMELAPSE, resolution: Number(el('res').value) });
    const name = suggestFilename(TIMELAPSE, result.extension);
    downloadBlob(result.blob, name);
    setStatus('Готово: ' + name, 'done');
  } catch (err) {
    setStatus(err.message || 'Не вдалося зберегти кадр');
  } finally {
    el('frame').disabled = false;
  }
};
</script>
</body>
</html>`;

const out = path.join(__dirname, '..', 'demo-export.html');
fs.writeFileSync(out, html);
console.log(`Демо експорту зібрано: ${out} (${(html.length / 1024).toFixed(0)} КБ)`);
console.log(`  картинка: ${art.name}, ${art.palette.length} кольорів, ${art.filledCount} пікселів`);
console.log(`  журнал: ${log.length} мазків, ${timelapse.contributors.length} учасників`);
console.log(`  точність: ${Math.round(timelapse.finalStats.accuracy * 100)}%, подія тривала ${Math.round(t / 3600000)}г`);
