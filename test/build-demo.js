'use strict';
/**
 * Збирає автономну сторінку-демо "Щоденного виклику".
 *
 * Кладе всередину реальні згенеровані головоломки на кілька діб, щоб
 * режим можна було спробувати без сервера — логіка підрахунку і правила
 * ті самі, що на бекенді.
 */

process.env.PLOSHA_DATA_DIR = '/tmp/plosha-demo-build';

const fs = require('fs');
const path = require('path');
const daily = require('../src/daily');

const DAYS = 5;
const start = new Date();
const puzzles = [];

for (let i = 0; i < DAYS; i++) {
  const key = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
  const p = daily.getPuzzle(key);
  puzzles.push({
    dateKey: p.dateKey,
    size: p.size,
    rolls: p.rolls,
    budget: p.budget,
    mask: Array.from(p.mask),
    zones: Array.from(p.zones),
    targetCells: p.targetCells,
    artName: p.artName,
  });
}

const html = `<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Площа — Щоденний виклик</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Unbounded:wght@400;700;900&family=Inter:wght@400;500;600;700&display=swap');
:root{--bg:#0f0e17;--surface:#1a1928;--surface2:#21203a;--border:#2e2c45;--border-hi:#423f63;
--p1:#e94560;--p2:#00c2a8;--neutral:#a8a4c8;--dim:#6f6b94;--white:#f0eeff;--accent:#7c5cbf;
--mine:#ff4d4d;--block:#ffd700;--green:#34d399;--gold:#ffd700;}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent;}
body{background:var(--bg);color:var(--white);font-family:'Inter',sans-serif;min-height:100vh;padding:20px 5% 40px;}
body::before{content:'';position:fixed;inset:0;background:radial-gradient(900px 500px at 15% -5%,rgba(124,92,191,.16),transparent 65%),radial-gradient(700px 420px at 85% 0%,rgba(0,194,168,.1),transparent 60%);pointer-events:none;}
.wrap{position:relative;max-width:1080px;margin:0 auto;}
header{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap;margin-bottom:18px;}
h1{font-family:'Unbounded',sans-serif;font-size:1.5rem;font-weight:900;background:linear-gradient(135deg,var(--p1),var(--p2));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}
.sub{font-size:.78rem;color:var(--neutral);margin-top:3px;}
.spacer{flex:1;}
.layout{display:grid;grid-template-columns:1fr;gap:14px;}
@media(min-width:900px){.layout{grid-template-columns:300px 1fr;align-items:start;}}
.side{display:flex;flex-direction:column;gap:12px;}
.main{display:flex;flex-direction:column;gap:12px;min-width:0;}
.panel{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:14px 16px;}
.panel-title{font-size:.62rem;color:var(--dim);text-transform:uppercase;letter-spacing:.09em;margin-bottom:10px;}
.btn{font-family:'Unbounded',sans-serif;font-size:.68rem;font-weight:700;border:none;border-radius:10px;cursor:pointer;padding:9px 15px;color:#fff;transition:opacity .15s,transform .1s;}
.btn:hover{opacity:.87;} .btn:active{transform:scale(.96);} .btn:disabled{opacity:.3;cursor:not-allowed;}
.btn-outline{background:transparent;border:1px solid var(--border);color:var(--neutral);}
.btn-outline:hover{border-color:var(--neutral);color:var(--white);}
.btn-green{background:linear-gradient(135deg,#059669,var(--green));}
.btn-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;}
.roll-queue{display:flex;gap:6px;flex-wrap:wrap;}
.roll-chip{position:relative;min-width:54px;border:2px solid var(--border);border-radius:10px;background:var(--bg);padding:8px 6px 6px;text-align:center;cursor:pointer;transition:.15s;}
.roll-chip:hover:not(.used){border-color:var(--border-hi);}
.roll-chip.current{border-color:var(--p2);background:rgba(0,194,168,.1);box-shadow:0 0 0 3px rgba(0,194,168,.12);}
.roll-chip.used{opacity:.3;cursor:default;}
.roll-chip.used::after{content:'✓';position:absolute;top:2px;right:5px;font-size:.6rem;color:var(--green);}
.rc-idx{position:absolute;top:2px;left:5px;font-size:.54rem;color:var(--dim);}
.rc-dims{font-family:'Unbounded',sans-serif;font-size:.84rem;font-weight:900;}
.rc-area{font-size:.56rem;color:var(--dim);}
.canvas-wrap{border:1px solid var(--border);border-radius:14px;background:var(--bg);padding:10px;display:flex;justify-content:center;overflow:auto;}
canvas{display:block;image-rendering:pixelated;cursor:crosshair;touch-action:none;}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(80px,1fr));gap:8px;}
.stat{background:var(--bg);border:1px solid var(--border);border-radius:9px;padding:8px 10px;}
.stat-label{font-size:.56rem;color:var(--dim);text-transform:uppercase;letter-spacing:.06em;}
.stat-value{font-family:'Unbounded',sans-serif;font-size:1rem;font-weight:900;margin-top:2px;}
.stat-value.bad{color:var(--mine);} .stat-value.gold{color:var(--gold);} .stat-value.good{color:var(--green);}
.progress{height:7px;background:var(--bg);border:1px solid var(--border);border-radius:999px;overflow:hidden;margin-top:10px;}
.progress-fill{height:100%;background:linear-gradient(90deg,var(--p2),var(--green));transition:width .35s cubic-bezier(.4,0,.2,1);}
.score-line{display:flex;justify-content:space-between;font-size:.73rem;padding:3px 0;}
.score-line span:first-child{color:var(--neutral);}
.score-line b{font-family:'Unbounded',sans-serif;}
.score-line.pos b{color:var(--green);} .score-line.neg b{color:var(--mine);}
.score-line.total{border-top:1px solid var(--border);margin-top:6px;padding-top:8px;font-size:.86rem;}
.score-line.total b{font-size:1.15rem;color:var(--gold);}
.status{font-size:.74rem;color:var(--neutral);min-height:18px;margin-top:8px;}
.status.ok{color:var(--green);} .status.warn{color:#fb923c;}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:.66rem;color:var(--dim);}
.legend-item{display:flex;align-items:center;gap:5px;}
.legend-box{width:11px;height:11px;border-radius:3px;}
select{background:var(--bg);border:1px solid var(--border);border-radius:8px;color:var(--white);font-family:'Inter',sans-serif;font-size:.8rem;padding:8px 10px;outline:none;}
.note{font-size:.72rem;color:var(--dim);line-height:1.55;}
.tiny{font-size:.62rem;color:var(--dim);}
.banner{background:linear-gradient(135deg,rgba(124,92,191,.18),rgba(0,194,168,.1));border:1px solid var(--border-hi);border-radius:14px;padding:13px 16px;font-size:.78rem;color:var(--neutral);line-height:1.6;margin-bottom:16px;}
.banner b{color:var(--white);}
</style>
</head>
<body>
<div class="wrap">
<header>
  <div>
    <h1>ПЛОЩА · ЩОДЕННИЙ ВИКЛИК</h1>
    <div class="sub" id="subtitle">—</div>
  </div>
  <div class="spacer"></div>
  <select id="day-select"></select>
</header>

<div class="banner">
  <b>Демо головного режиму.</b> Усі гравці світу отримують ці самі 10 кидків, це саме поле й ту саму
  ціль — і бачать кидки <b>наперед</b>. Тому це головоломка на замощення, а не гра на удачу.
  Клікай по полю, щоб ставити прямокутник. <b>R</b> — поворот, <b>Ctrl+Z</b> — скасувати.
</div>

<div class="layout">
  <div class="side">
    <div class="panel">
      <div class="panel-title">Прогрес</div>
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">Покрито</div><div class="stat-value" id="s-cov">0</div></div>
        <div class="stat"><div class="stat-label">Ціль</div><div class="stat-value" id="s-tgt">0</div></div>
        <div class="stat"><div class="stat-label">Обрізано</div><div class="stat-value bad" id="s-over">0</div></div>
        <div class="stat"><div class="stat-label">Бонуси</div><div class="stat-value gold" id="s-blk">0</div></div>
        <div class="stat"><div class="stat-label">Міни</div><div class="stat-value bad" id="s-mine">0</div></div>
        <div class="stat"><div class="stat-label">Бюджет</div><div class="stat-value" id="s-bud">0</div></div>
      </div>
      <div class="progress"><div class="progress-fill" id="s-prog" style="width:0%"></div></div>
      <div class="btn-row" style="margin-top:7px;justify-content:space-between">
        <span class="tiny">Покриття силуету</span><span class="tiny" id="s-pct">0%</span>
      </div>
    </div>
    <div class="panel">
      <div class="panel-title">Розклад балів</div>
      <div id="score-lines"></div>
    </div>
    <div class="panel">
      <div class="panel-title">Як рахується</div>
      <div class="note">
        Покрита клітинка силуету <b>+100</b>, виліз за контур <b>−45</b>,
        бонусна зона <b>+150</b>, міна <b>−200</b>, кожна використана
        клітинка площі <b>+5</b>, пропущений кидок <b>−30</b>.
        Ідеальне замощення — <b>+2500</b>.
      </div>
    </div>
  </div>

  <div class="main">
    <div class="panel">
      <div class="btn-row" style="margin-bottom:10px">
        <span class="panel-title" style="margin:0">Кидки дня — усі відомі наперед</span>
        <span class="spacer"></span><span class="tiny">Клікни, щоб обрати</span>
      </div>
      <div class="roll-queue" id="rolls"></div>
    </div>
    <div class="panel">
      <div class="btn-row">
        <button class="btn btn-outline" id="b-rot">↻ Повернути</button>
        <button class="btn btn-outline" id="b-undo">↶ Скасувати</button>
        <button class="btn btn-outline" id="b-reset">⟲ Спочатку</button>
        <span class="spacer"></span>
        <button class="btn btn-green" id="b-auto">🤖 Показати рішення бота</button>
      </div>
      <div class="status" id="status">Сплануй замощення: кидки не змінюються, тож усе залежить від тебе.</div>
    </div>
    <div class="canvas-wrap"><canvas id="cv"></canvas></div>
    <div class="legend">
      <span class="legend-item"><span class="legend-box" style="background:#3a3468"></span>Ціль (силует)</span>
      <span class="legend-item"><span class="legend-box" style="background:#00c2a8"></span>Твоє замощення</span>
      <span class="legend-item"><span class="legend-box" style="background:transparent;border:1px dashed #6f6b94"></span>Обріжеться</span>
      <span class="legend-item"><span class="legend-box" style="background:#ff4d4d;border-radius:50%"></span>Міна −200</span>
      <span class="legend-item"><span class="legend-box" style="background:#ffd700;border-radius:50%"></span>Бонус +150</span>
    </div>
  </div>
</div>
</div>

<script>
const PUZZLES = ${JSON.stringify(puzzles)};
const SCORE = ${JSON.stringify(daily.SCORE)};
const C_TARGET='#3a3468', C_EMPTY='#131222', C_FILL='#00c2a8', C_CLIP='#6f6b94';

let P, grid, moves=[], active=0, rot=false, preview=null, cell=26;
const cv=document.getElementById('cv'), ctx=cv.getContext('2d'), GAP=1;

function loadDay(i){
  P=PUZZLES[i]; grid=new Int8Array(P.size*P.size).fill(-1);
  moves=[]; active=0; rot=false; preview=null;
  document.getElementById('subtitle').textContent=P.artName+' · '+P.dateKey+' · однаково для всіх гравців світу';
  document.getElementById('s-tgt').textContent=P.targetCells;
  document.getElementById('s-bud').textContent=P.budget;
  fit(); renderRolls(); renderStats(); draw();
  setStatus('Сплануй замощення: кидки не змінюються, тож усе залежить від тебе.','');
}
function fit(){
  const avail=Math.min(document.querySelector('.canvas-wrap').clientWidth-24, 620);
  cell=Math.max(10,Math.min(30,Math.floor((avail-(P.size-1)*GAP)/P.size)));
  const px=P.size*cell+(P.size-1)*GAP;
  const dpr=Math.min(2,window.devicePixelRatio||1);
  cv.width=px*dpr; cv.height=px*dpr; cv.style.width=px+'px'; cv.style.height=px+'px';
  ctx.setTransform(dpr,0,0,dpr,0,0);
}
const xy=(r,c)=>({x:c*(cell+GAP),y:r*(cell+GAP),s:cell});
const used=()=>new Set(moves.map(m=>m.roll));
function dims(){const[a,b]=P.rolls[active];return{w:rot?a:b,h:rot?b:a};}
// Прямокутник обрізається по силуету: за контур нічого не виходить.
// Розміщення, яке не накрило жодної клітинки фігури, — не хід, а
// безкоштовний спосіб позбутися штрафу за пропуск, тому відхиляється.
function canPlace(r,c,w,h){
  if(r<0||c<0||r+h>P.size||c+w>P.size)return false;
  let hits=0;
  for(let dr=0;dr<h;dr++)for(let dc=0;dc<w;dc++){
    const i=(r+dr)*P.size+c+dc;
    if(grid[i]>=0)return false;
    if(P.mask[i]===1)hits++;
  }
  return hits>0;
}
function renderRolls(){
  const box=document.getElementById('rolls'), u=used(); box.innerHTML='';
  P.rolls.forEach(([d1,d2],i)=>{
    const el=document.createElement('div'); const isU=u.has(i);
    el.className='roll-chip'+(isU?' used':'')+(i===active&&!isU?' current':'');
    const w=rot?d1:d2,h=rot?d2:d1;
    el.innerHTML='<span class="rc-idx">'+(i+1)+'</span><div class="rc-dims">'+
      ((i===active&&!isU)?w+'×'+h:d1+'×'+d2)+'</div><div class="rc-area">'+(d1*d2)+' кл.</div>';
    if(!isU) el.onclick=()=>{active=i;preview=null;renderRolls();draw();};
    box.appendChild(el);
  });
}
function advance(){const u=used();for(let i=0;i<P.rolls.length;i++){const k=(active+i)%P.rolls.length;if(!u.has(k)){active=k;return true;}}return false;}
function draw(){
  const px=P.size*cell+(P.size-1)*GAP; ctx.clearRect(0,0,px,px);
  for(let r=0;r<P.size;r++)for(let c=0;c<P.size;c++){
    const i=r*P.size+c, filled=grid[i]>=0, inT=P.mask[i]===1, {x,y,s}=xy(r,c);
    ctx.fillStyle=filled?C_FILL:(inT?C_TARGET:C_EMPTY);
    ctx.fillRect(x,y,s,s);
    if(filled&&s>=6){ctx.fillStyle='rgba(0,0,0,.16)';ctx.fillRect(x,y+s-2,s,2);ctx.fillRect(x+s-2,y,2,s);}
    if(!filled&&inT){ctx.strokeStyle='rgba(124,92,191,.5)';ctx.lineWidth=1;ctx.strokeRect(x+.5,y+.5,s-1,s-1);}
    const z=P.zones[i];
    if(z){ctx.beginPath();ctx.arc(x+s/2,y+s/2,Math.max(2,s*.2),0,6.284);
      ctx.fillStyle=z===1?'#ff4d4d':'#ffd700';ctx.fill();
      if(filled){ctx.strokeStyle='rgba(0,0,0,.55)';ctx.lineWidth=1;ctx.stroke();}}
  }
  if(preview){
    const{r,c,w,h,valid}=preview;
    for(let dr=0;dr<h;dr++)for(let dc=0;dc<w;dc++){
      const pr=r+dr,pc=c+dc; if(pr<0||pr>=P.size||pc<0||pc>=P.size)continue;
      const i=pr*P.size+pc,{x,y,s}=xy(pr,pc), good=valid&&P.mask[i]===1;
      // Те, що обріжеться, малюємо пунктиром без заливки: воно не
      // зʼявиться на полі, тож фарбувати його — обіцяти неправду.
      if(good){ctx.fillStyle='rgba(0,194,168,.5)';ctx.fillRect(x,y,s,s);
        ctx.strokeStyle=C_FILL;ctx.lineWidth=1.5;ctx.strokeRect(x+.75,y+.75,s-1.5,s-1.5);}
      else{ctx.strokeStyle=valid?C_CLIP:'#f44';ctx.lineWidth=1;ctx.setLineDash([3,2]);
        ctx.strokeRect(x+.75,y+.75,s-1.5,s-1.5);ctx.setLineDash([]);}
    }
  }
}
function hover(r,c){
  if(used().has(active)){preview=null;draw();return;}
  const{w,h}=dims();
  let ar=Math.max(0,Math.min(P.size-h,r-Math.floor(h/2)));
  let ac=Math.max(0,Math.min(P.size-w,c-Math.floor(w/2)));
  preview={r:ar,c:ac,w,h,valid:canPlace(ar,ac,w,h)}; draw();
}
function place(r,c,w,h){
  const cells=[],mi=moves.length; let clipped=0;
  for(let dr=0;dr<h;dr++)for(let dc=0;dc<w;dc++){
    const i=(r+dr)*P.size+c+dc;
    if(P.mask[i]===1){grid[i]=mi;cells.push(i);} else clipped++;
  }
  moves.push({roll:active,r,c,rot,w,h,cells,clipped}); preview=null;
  const more=advance(); renderRolls(); renderStats(); draw();
  if(!more)setStatus('Усі кидки використано. Спробуй інше замощення, щоб вибити більше.','ok');
}
function evaluate(){
  let cov=0,over=0,blk=0,mn=0,area=0;
  for(let i=0;i<grid.length;i++){ if(grid[i]<0)continue;
    cov++; if(P.zones[i]===1)mn++; if(P.zones[i]===2)blk++; }
  moves.forEach(m=>{area+=m.w*m.h; over+=m.clipped||0;});
  const skip=P.rolls.length-moves.length, covg=P.targetCells?cov/P.targetCells:0;
  const perfect=cov===P.targetCells&&over===0;
  const parts={
    coveredPts:cov*SCORE.perCovered, overflowPts:over*SCORE.perClipped,
    blockPts:blk*SCORE.perBlock, minePts:mn*SCORE.perMine,
    rollPts:area*SCORE.perRollArea, completionPts:Math.round(covg*SCORE.completionCurve),
    perfectPts:perfect?SCORE.perfectBonus:0, skipPts:skip*SCORE.skipPenalty};
  return{cov,over,blk,mn,area,skip,covg,perfect,parts,
    score:Math.max(0,Object.values(parts).reduce((a,b)=>a+b,0))};
}
function renderStats(){
  const e=evaluate();
  document.getElementById('s-cov').textContent=e.cov;
  document.getElementById('s-over').textContent=e.over;
  document.getElementById('s-blk').textContent=e.blk;
  document.getElementById('s-mine').textContent=e.mn;
  document.getElementById('s-pct').textContent=Math.round(e.covg*100)+'%';
  document.getElementById('s-prog').style.width=Math.min(100,e.covg*100)+'%';
  const rows=[['Покрито силуету',e.parts.coveredPts,e.cov+' кл.'],
    ['Обрізана площа',e.parts.overflowPts,e.over+' кл.'],
    ['Бонусні зони',e.parts.blockPts,e.blk+' шт.'],
    ['Міни',e.parts.minePts,e.mn+' шт.'],
    ['Використана площа',e.parts.rollPts,e.area+' кл.'],
    ['Завершеність',e.parts.completionPts,Math.round(e.covg*100)+'%'],
    ['Пропущені кидки',e.parts.skipPts,e.skip+' шт.']];
  if(e.perfect)rows.push(['Ідеальне замощення',e.parts.perfectPts,'🎯']);
  const html=rows.filter(r=>r[1]!==0).map(([l,v,n])=>
    '<div class="score-line '+(v>0?'pos':'neg')+'"><span>'+l+
    ' <span class="tiny">'+n+'</span></span><b>'+(v>0?'+':'')+v+'</b></div>').join('');
  document.getElementById('score-lines').innerHTML=
    (html||'<div class="note">Постав перший прямокутник.</div>')+
    '<div class="score-line total"><span>Разом</span><b>'+e.score+'</b></div>';
}
function setStatus(t,k){const el=document.getElementById('status');el.textContent=t;el.className='status'+(k?' '+k:'');}

/** Жадібний бот — показує, наскільки добре можна зіграти. */
function autoSolve(){
  grid=new Int8Array(P.size*P.size).fill(-1); moves=[];
  P.rolls.forEach((pair,ri)=>{
    const[d1,d2]=pair; let best=null,bs=0;
    for(const rt of (d1===d2?[false]:[false,true])){
      const w=rt?d1:d2,h=rt?d2:d1;
      for(let r=0;r+h<=P.size;r++)for(let c=0;c+w<=P.size;c++){
        if(!canPlace(r,c,w,h))continue; let s=0;
        for(let dr=0;dr<h;dr++)for(let dc=0;dc<w;dc++){
          const i=(r+dr)*P.size+c+dc;
          s+=P.mask[i]?1:-1.6; if(P.zones[i]===1)s-=3; if(P.zones[i]===2)s+=2;}
        if(s>bs){bs=s;best={r,c,rot:rt,w,h};}}}
    if(best){const mi=moves.length,cells=[];
      for(let dr=0;dr<best.h;dr++)for(let dc=0;dc<best.w;dc++){
        const i=(best.r+dr)*P.size+best.c+dc;grid[i]=mi;cells.push(i);}
      moves.push({roll:ri,...best,cells});}
  });
  advance(); renderRolls(); renderStats(); draw();
  const e=evaluate();
  setStatus('Бот набрав '+e.score+' балів при покритті '+Math.round(e.covg*100)+'%. Обійдеш?','warn');
}

const pos=ev=>{const b=cv.getBoundingClientRect(),s=cell+GAP;
  return{r:Math.floor((ev.clientY-b.top)/s),c:Math.floor((ev.clientX-b.left)/s)};};
cv.addEventListener('mousemove',e=>{const{r,c}=pos(e);hover(r,c);});
cv.addEventListener('mouseleave',()=>{preview=null;draw();});
cv.addEventListener('click',()=>{ if(preview&&preview.valid)place(preview.r,preview.c,preview.w,preview.h);
  else setStatus('Тут не поміститься — прямокутники не можуть накладатися.','warn');});
cv.addEventListener('touchmove',e=>{e.preventDefault();const t=e.touches[0];const{r,c}=pos(t);hover(r,c);},{passive:false});
cv.addEventListener('touchstart',e=>{const t=e.touches[0];const{r,c}=pos(t);hover(r,c);},{passive:true});
cv.addEventListener('touchend',e=>{e.preventDefault();if(preview&&preview.valid)place(preview.r,preview.c,preview.w,preview.h);},{passive:false});

document.getElementById('b-rot').onclick=()=>{rot=!rot;renderRolls();
  if(preview)hover(preview.r+Math.floor(preview.h/2),preview.c+Math.floor(preview.w/2));else draw();};
document.getElementById('b-undo').onclick=()=>{const m=moves.pop();if(!m)return;
  m.cells.forEach(i=>grid[i]=-1);active=m.roll;rot=m.rot;preview=null;
  renderRolls();renderStats();draw();setStatus('Хід скасовано.','');};
document.getElementById('b-reset').onclick=()=>{grid.fill(-1);moves=[];active=0;preview=null;
  renderRolls();renderStats();draw();setStatus('Поле очищено — пробуй інше замощення.','');};
document.getElementById('b-auto').onclick=autoSolve;
document.addEventListener('keydown',e=>{
  if(e.key==='r'||e.key==='R'){document.getElementById('b-rot').click();}
  else if((e.ctrlKey||e.metaKey)&&e.key==='z'){e.preventDefault();document.getElementById('b-undo').click();}});

const sel=document.getElementById('day-select');
PUZZLES.forEach((p,i)=>{const o=document.createElement('option');o.value=i;
  o.textContent=p.dateKey+' — '+p.artName;sel.appendChild(o);});
sel.onchange=()=>loadDay(+sel.value);
window.addEventListener('resize',()=>{fit();draw();});
loadDay(0);
</script>
</body>
</html>`;

const out = path.join(__dirname, '..', 'demo-daily.html');
fs.writeFileSync(out, html);
console.log(`Демо зібрано: ${out} (${(html.length / 1024).toFixed(0)} КБ)`);
puzzles.forEach((p) =>
  console.log(`  ${p.dateKey}  ${p.artName.padEnd(12)} ціль ${p.targetCells}, бюджет ${p.budget}`)
);
