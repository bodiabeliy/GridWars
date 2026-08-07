/**
 * PvP-клієнт: кімнати, лобі, ігровий процес.
 * Будується поверх core.js; не має глобальних змінних.
 */

import {
  state,
  COLORS,
  show,
  onScreen,
  connectSocket,
  wsSend,
  onSocketMessage,
  PixelCanvas,
  registerCanvas,
  toast,
  snack,
  hexA,
  escapeHtml,
} from './core.js';
import { t } from './i18n.js';

// ══════════════════════════════════════════════════════════════
// ВНУТРІШНІЙ СТАН PvP
// ══════════════════════════════════════════════════════════════
let myId   = null;   // UUID гравця, отриманий від сервера
let myIdx  = -1;     // індекс у масиві players
let roomCode = '';   // поточний код кімнати
let isHost = false;  // чи є хост

let GS      = null;  // публічний gameState (з сервера)
let players = [];    // список гравців (з GS.players)

let orient  = 'h';   // орієнтація прямокутника: 'h' | 'v'
let preview = null;  // { r, c, w, h, valid }

// Черга повідомлень, що мають надіслатись після відкриття сокету
let _pendingMsg = null;

// PixelCanvas для ігрового поля
let pc = null;

// ══════════════════════════════════════════════════════════════
// ІНІЦІАЛІЗАЦІЯ (викликається один раз з main.js)
// ══════════════════════════════════════════════════════════════
export function initPvP() {
  _wireTabs();
  _wireMenuButtons();
  _wireCreateButton();
  _wireLobbyButtons();
  _wireGameButtons();
  _initCanvas();
  _subscribeSocket();

  // При відкритті ігрового екрана підганяємо розміри полотна
  onScreen('game-screen', () => {
    if (pc) pc.fit();
  });

  // При відкритті меню — заповнюємо ім'я з профілю
  onScreen('menu-screen', _prefillNames);
}

// ══════════════════════════════════════════════════════════════
// ЗАПОВНЕННЯ ІМЕНІ З ПРОФІЛЮ
// ══════════════════════════════════════════════════════════════
function _prefillNames() {
  const name = state.profile?.name || '';
  const mpName  = document.getElementById('mp-name');
  const botName = document.getElementById('bot-name');
  const crName  = document.getElementById('cr-name');
  if (mpName  && !mpName.value)  mpName.value  = name;
  if (botName && !botName.value) botName.value = name;
  if (crName  && !crName.value)  crName.value  = name;
}

// ══════════════════════════════════════════════════════════════
// ТАБИ МЕНЮ: «Мультиплеєр» / «З ботом»
// ══════════════════════════════════════════════════════════════
function _wireTabs() {
  const tabs = document.querySelectorAll('[data-pvptab]');
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.pvptab;
      tabs.forEach((b) => b.classList.toggle('active', b.dataset.pvptab === tab));
      const multi = document.getElementById('tab-multi');
      const bot   = document.getElementById('tab-bot');
      if (multi) multi.style.display = tab === 'multi' ? '' : 'none';
      if (bot)   bot.style.display   = tab === 'bot'   ? '' : 'none';
    });
  });
}

// ══════════════════════════════════════════════════════════════
// КНОПКИ МЕНЮ
// ══════════════════════════════════════════════════════════════
function _wireMenuButtons() {
  const btnCreate = document.getElementById('btn-go-create');
  if (btnCreate) btnCreate.addEventListener('click', _goCreate);

  const btnJoin = document.getElementById('btn-join');
  if (btnJoin) btnJoin.addEventListener('click', _doJoin);

  // Дозволяємо Ентер у полі коду
  const joinCode = document.getElementById('join-code');
  if (joinCode) {
    joinCode.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') _doJoin();
    });
  }

  const btnBot = document.getElementById('btn-start-bot');
  if (btnBot) btnBot.addEventListener('click', _startBot);
}

// ══════════════════════════════════════════════════════════════
// КНОПКИ ЕКРАНА СТВОРЕННЯ КІМНАТИ
// ══════════════════════════════════════════════════════════════
function _wireCreateButton() {
  const btn = document.getElementById('btn-do-create');
  if (btn) btn.addEventListener('click', _doCreate);
}

// ══════════════════════════════════════════════════════════════
// КНОПКИ ЛОБІ
// ══════════════════════════════════════════════════════════════
function _wireLobbyButtons() {
  const btnStart = document.getElementById('btn-start');
  if (btnStart) btnStart.addEventListener('click', () => wsSend({ type: 'start_game' }));

  const btnLeave = document.getElementById('btn-leave');
  if (btnLeave) btnLeave.addEventListener('click', _doLeave);

  const btnCopy = document.getElementById('btn-copy-code');
  if (btnCopy) btnCopy.addEventListener('click', _copyCode);
}

// ══════════════════════════════════════════════════════════════
// КНОПКИ ІГРОВОГО ПАНЕЛІ ДІЙ
// ══════════════════════════════════════════════════════════════
function _wireGameButtons() {
  const btnRoll   = document.getElementById('btn-roll');
  const btnOrient = document.getElementById('btn-orient');
  const btnPlace  = document.getElementById('btn-place');
  const btnSkip   = document.getElementById('btn-skip');

  if (btnRoll)   btnRoll.addEventListener('click',   _sendRoll);
  if (btnOrient) btnOrient.addEventListener('click', _toggleOrient);
  if (btnPlace)  btnPlace.addEventListener('click',  _sendPlace);
  if (btnSkip)   btnSkip.addEventListener('click',   _sendSkip);
}

// ══════════════════════════════════════════════════════════════
// ІГРОВЕ ПОЛОТНО (PixelCanvas)
// ══════════════════════════════════════════════════════════════
function _initCanvas() {
  const el = document.getElementById('grid-canvas');
  if (!el) return;

  pc = registerCanvas(new PixelCanvas(el, { size: 16, gap: 1, minCell: 7, maxCell: 24 }));

  pc.setDraw((ctx, canvas) => _drawGrid(ctx, canvas));

  pc.onHover((r, c) => {
    if (!_isMyTurn() || !GS || GS.phase !== 'place') return;
    _updatePreview(r, c);
  });

  pc.onLeave(() => {
    preview = null;
    if (pc) pc.draw();
  });

  pc.onPick((r, c) => {
    if (!_isMyTurn() || !GS || GS.phase !== 'place') return;
    _updatePreview(r, c);
    if (preview && preview.valid) _sendPlace();
  });
}

// ══════════════════════════════════════════════════════════════
// МАЛЮВАННЯ ПОЛЯ
// ══════════════════════════════════════════════════════════════
function _drawGrid(ctx, canvas) {
  if (!GS) return;

  const size = GS.side;

  // Малюємо кожну клітинку
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const idx   = r * size + c;
      const owner = GS.grid[idx];

      if (owner >= 0) {
        // Заповнена клітинка з легким тінюванням (через cellFill)
        canvas.cellFill(r, c, COLORS[owner]);
      } else {
        // Порожня клітинка
        const { x, y, s } = canvas.xy(r, c);
        ctx.fillStyle = '#1a1928';
        ctx.fillRect(x, y, s, s);
        ctx.strokeStyle = '#2e2c45';
        ctx.lineWidth = 0.5;
        ctx.strokeRect(x + 0.25, y + 0.25, s - 0.5, s - 0.5);
      }
    }
  }

  // Прев'ю розміщення прямокутника
  if (preview && _isMyTurn() && GS.phase === 'place') {
    const { r: pr, c: pc_, w, h, valid } = preview;
    const fillColor    = valid ? hexA(COLORS[myIdx], 0.52) : 'rgba(255,60,60,.3)';
    const strokeColor  = valid ? COLORS[myIdx] : '#f44';

    for (let dr = 0; dr < h; dr++) {
      for (let dc = 0; dc < w; dc++) {
        const row = pr + dr, col = pc_ + dc;
        if (!canvas.inside(row, col)) continue;
        const { x, y, s } = canvas.xy(row, col);
        ctx.fillStyle = fillColor;
        ctx.fillRect(x, y, s, s);
        canvas.cellOutline(row, col, strokeColor, 1.5);
      }
    }
  }
}

// ══════════════════════════════════════════════════════════════
// ОНОВЛЕННЯ ПРЕВ'Ю РОЗМІЩЕННЯ
// ══════════════════════════════════════════════════════════════
function _updatePreview(r, c) {
  if (!GS || !GS.dice) return;
  const [d1, d2] = GS.dice;
  const w  = orient === 'h' ? d2 : d1;
  const h  = orient === 'h' ? d1 : d2;
  const ar = r - Math.floor(h / 2);
  const ac = c - Math.floor(w / 2);
  const valid = _canPlaceClient(ar, ac, w, h);
  preview = { r: ar, c: ac, w, h, valid };

  const btnPlace = document.getElementById('btn-place');
  if (btnPlace) btnPlace.disabled = !valid;

  if (pc) pc.draw();
}

// ══════════════════════════════════════════════════════════════
// КЛІЄНТСЬКА ПЕРЕВІРКА МОЖЛИВОСТІ РОЗМІЩЕННЯ
// Дзеркалить правила сервера: canPlace у gameCore.
// ══════════════════════════════════════════════════════════════
function _canPlaceClient(r, c, w, h) {
  if (!GS) return false;
  const side = GS.side;
  // Прямокутник має повністю вміщатися на полі
  if (r < 0 || c < 0 || r + h > side || c + w > side) return false;

  // Перевіряємо клітинки всередині та по периметру
  for (let dr = -1; dr <= h; dr++) {
    for (let dc = -1; dc <= w; dc++) {
      const pr = r + dr, pc_ = c + dc;
      if (pr < 0 || pr >= side || pc_ < 0 || pc_ >= side) continue;
      const idx  = pr * side + pc_;
      const inR  = dr >= 0 && dr < h && dc >= 0 && dc < w;
      if (inR) {
        // Всередині: клітинка має бути вільною
        if (GS.grid[idx] >= 0) return false;
      } else {
        // Периметр: сусідні клітинки не повинні належати іншому гравцю
        const owner = GS.grid[idx];
        if (owner >= 0 && owner !== myIdx) return false;
      }
    }
  }
  return true;
}

// ══════════════════════════════════════════════════════════════
// ПІДПИСКА НА СОКЕТ
// ══════════════════════════════════════════════════════════════
function _subscribeSocket() {
  onSocketMessage((msg) => {
    switch (msg.type) {
      case '_open':
        // Надсилаємо відкладене повідомлення, якщо є
        if (_pendingMsg) {
          wsSend(_pendingMsg);
          _pendingMsg = null;
        }
        break;

      case 'room_created':
        myId     = msg.playerId;
        roomCode = msg.code;
        show('lobby-screen');
        _setEl('lobby-code', msg.code);
        break;

      case 'room_joined':
        myId     = msg.playerId;
        roomCode = msg.code;
        show('lobby-screen');
        _setEl('lobby-code', msg.code);
        break;

      case 'lobby_update':
        _renderLobby(msg.players, msg.settings);
        break;

      case 'game_started':
        GS      = msg.gameState;
        players = GS.players;
        myIdx   = players.findIndex((p) => p.id === myId);
        show('game-screen');
        // pc.fit() має бути після show(), бо потрібна ширина контейнера
        if (pc) {
          pc.setSize(GS.side);
          pc.fit();
        }
        _applyGS(GS);
        break;

      case 'dice_rolled':
        if (GS) {
          GS.dice  = msg.dice;
          GS.phase = 'place';
          // Оновлюємо решту стану, якщо сервер надіслав повний gameState
          if (msg.gameState) GS = { ...msg.gameState, dice: msg.dice, phase: 'place' };
        }
        _animDice(msg.dice);
        _showEl('rect-hint');
        _updateRectLabel(msg.dice);
        if (msg.player === myIdx) _showPlaceControls();
        if (GS) _applyGS(GS, false);
        break;

      case 'placed':
        GS = msg.gameState;
        if (pc) pc.draw();
        if (msg.result && msg.result.event) _handleBonus(msg.result.event, msg.player);
        _applyGS(GS, false);
        break;

      case 'skipped':
        if (msg.gameState) GS = msg.gameState;
        if (GS) _applyGS(GS);
        _setStatus(t('pvp.status.playerSkipped', { name: players[msg.player]?.name || '' }), 'warn');
        break;

      case 'turn_start':
        GS = msg.gameState;
        _resetTurnUI();
        _applyGS(GS);
        break;

      case 'game_over':
        GS = msg.gameState;
        if (pc) pc.draw();
        setTimeout(() => _showEnd(GS), 700);
        break;

      case 'player_disconnected':
        _setStatus(t('pvp.status.playerDisconnected'), 'warn');
        break;

      case 'error':
        _menuErr(msg.message);
        _setStatus(msg.message, 'bad');
        break;

      default:
        // Не наше повідомлення — ігноруємо
        break;
    }
  });
}

// ══════════════════════════════════════════════════════════════
// ДІЇ ГРАВЦЯ
// ══════════════════════════════════════════════════════════════

/** Переходить до екрана створення, заповнює ім'я з поля меню. */
function _goCreate() {
  const mpName = document.getElementById('mp-name');
  const crName = document.getElementById('cr-name');
  if (crName) crName.value = mpName?.value || state.profile?.name || '';
  show('create-screen');
}

/** Створює нову кімнату. */
function _doCreate() {
  const name   = (document.getElementById('cr-name')?.value.trim()) || state.profile?.name || t('pvp.defaultPlayer');
  const rounds = +(document.getElementById('cr-rounds')?.value) || 10;
  isHost = true;
  _sendOrQueue({ type: 'create_room', name, rounds, withBot: false });
}

/** Приєднується до існуючої кімнати за кодом. */
function _doJoin() {
  const code = document.getElementById('join-code')?.value.trim().toUpperCase() || '';
  const name = document.getElementById('mp-name')?.value.trim() || state.profile?.name || t('pvp.defaultPlayer');
  if (!code) { _menuErr(t('pvp.menu.enterCode')); return; }
  isHost = false;
  _sendOrQueue({ type: 'join_room', code, name });
}

/** Запускає гру з ботом. */
function _startBot() {
  const name   = document.getElementById('bot-name')?.value.trim() || state.profile?.name || t('pvp.defaultPlayer');
  const rounds = +(document.getElementById('bot-rounds')?.value) || 10;
  isHost = true;
  _sendOrQueue({ type: 'create_room', name, rounds, withBot: true, botName: t('pvp.defaultBot') });
}

/** Залишає кімнату/гру і повертається до меню. */
function _doLeave() {
  // Закриваємо сокет лише якщо він відкритий
  if (state.ws && state.ws.readyState === 1) state.ws.close();
  show('menu-screen');
}

/** Копіює код кімнати у буфер обміну. */
function _copyCode() {
  if (!roomCode) return;
  navigator.clipboard.writeText(roomCode).then(() => {
    toast('📋', t('pvp.toast.copiedCode'), roomCode);
  });
}

/** Надсилає кидок кубиків. */
function _sendRoll() {
  wsSend({ type: 'roll_dice' });
}

/** Пропускає хід. */
function _sendSkip() {
  wsSend({ type: 'skip_turn' });
}

/** Ставить прямокутник на поле. */
function _sendPlace() {
  if (!preview || !preview.valid) {
    _setStatus(t('pvp.status.noPreview'), 'warn');
    return;
  }
  wsSend({ type: 'place', r: preview.r, c: preview.c, w: preview.w, h: preview.h });
}

// ══════════════════════════════════════════════════════════════
// НАДСИЛАННЯ З ЧЕРГОЮ (для першого повідомлення до відкриття сокету)
// ══════════════════════════════════════════════════════════════
function _sendOrQueue(msg) {
  connectSocket();
  if (!wsSend(msg)) {
    // Сокет ще не відкритий — збережемо повідомлення
    _pendingMsg = msg;
  }
}

// ══════════════════════════════════════════════════════════════
// ЛОБІ
// ══════════════════════════════════════════════════════════════
function _renderLobby(pls, settings) {
  players = pls;

  const list = document.getElementById('lobby-players');
  if (list) {
    list.innerHTML = '';
    pls.forEach((p, i) => {
      const d = document.createElement('div');
      d.className = 'player-item';
      const badge = i === 0
        ? `<span class="badge host">${t('pvp.lobby.badgeHost')}</span>`
        : p.isBot
          ? `<span class="badge bot">${t('pvp.lobby.badgeBot')}</span>`
          : `<span class="badge">${t('pvp.lobby.badgePlayer')}</span>`;
      d.innerHTML =
        `<div class="color-dot" style="background:${COLORS[p.colorIdx]}"></div>` +
        `<span class="player-name">${escapeHtml(p.name)}</span>${badge}`;
      list.appendChild(d);
    });
  }

  const hint   = document.getElementById('lobby-hint');
  const btnSt  = document.getElementById('btn-start');
  const human  = pls.filter((p) => !p.isBot).length;

  if (hint) {
    hint.textContent = (human < 2 && !pls.some((p) => p.isBot))
      ? t('pvp.lobby.needMorePlayers')
      : t('pvp.lobby.ready', { count: pls.length });
  }
  if (btnSt) btnSt.style.display = isHost ? '' : 'none';

  // Автозапуск гри з ботом
  if (isHost && pls.some((p) => p.isBot)) {
    setTimeout(() => wsSend({ type: 'start_game' }), 400);
  }
}

// ══════════════════════════════════════════════════════════════
// ЗАСТОСУВАННЯ СТАНУ ГРИ
// ══════════════════════════════════════════════════════════════
function _applyGS(gs, redraw = true) {
  if (!gs) return;
  GS = gs;
  players = gs.players || players;
  if (redraw && pc) pc.draw();
  _renderScoreboard(gs);

  const cp    = gs.currentPlayer;
  const cpP   = players[cp];
  const cname = cpP?.name || '—';

  // Оновлюємо бічну панель
  _setEl('side-round', `${gs.currentRound}/${gs.nR}`);
  _setElStyle('side-turn-name', cname, { color: COLORS[cp] });

  // Оновлюємо панель дій
  _setElStyle('round-display', `${gs.currentRound}/${gs.nR}`);
  _setElStyle('turn-player', cname, { color: COLORS[cp] });

  const die1 = document.getElementById('die1');
  const die2 = document.getElementById('die2');
  if (die1) die1.style.borderColor = COLORS[cp];
  if (die2) die2.style.borderColor = COLORS[cp];

  const myTurn = _isMyTurn();
  const isBot  = cpP?.isBot;
  const wo     = document.getElementById('waiting-ov');
  const wtxt   = document.getElementById('waiting-txt');

  if (gs.phase === 'roll') {
    _hideEl('rect-hint');
    _showEl('btn-roll'); _hideEl('btn-orient'); _hideEl('btn-place'); _hideEl('btn-skip');
    const btnRoll = document.getElementById('btn-roll');
    if (btnRoll) btnRoll.disabled = !myTurn;
    if (wo)   wo.style.display = (myTurn || isBot) ? 'none' : 'flex';
    if (wtxt) wtxt.textContent = t('pvp.waiting.playerTurn', { name: cname });

    if (myTurn)     _setStatus(t('pvp.status.myTurnRoll'), 'ok');
    else if (isBot) _setStatus(t('pvp.status.botThinking', { name: cname }), '');
    else            _setStatus(t('pvp.status.waitingRoll', { name: cname }), '');

  } else if (gs.phase === 'place') {
    if (myTurn) {
      _showPlaceControls();
      if (wo) wo.style.display = 'none';
    } else {
      _hideEl('btn-roll'); _hideEl('btn-orient'); _hideEl('btn-place'); _hideEl('btn-skip');
      if (wo)   wo.style.display = isBot ? 'none' : 'flex';
      if (wtxt) wtxt.textContent = t('pvp.waiting.playerPlacing', { name: cname });
      if (isBot) _setStatus(t('pvp.status.botPlacing', { name: cname }), '');
    }

  } else if (gs.phase === 'finished') {
    _showEnd(gs);
  }
}

// ══════════════════════════════════════════════════════════════
// СКИДАННЯ UI НА ПОЧАТКУ ХОДУ
// ══════════════════════════════════════════════════════════════
function _resetTurnUI() {
  _setEl('die1', '?');
  _setEl('die2', '?');
  _hideEl('rect-hint');
  preview = null;
  orient  = 'h';
  const btnOrient = document.getElementById('btn-orient');
  if (btnOrient) btnOrient.textContent = t('pvp.orient.vertical');
}

// ══════════════════════════════════════════════════════════════
// ВІДОБРАЖЕННЯ КОНТРОЛІВ РОЗМІЩЕННЯ
// ══════════════════════════════════════════════════════════════
function _showPlaceControls() {
  _hideEl('btn-roll');
  _showEl('btn-orient');
  _showEl('btn-place');
  _showEl('btn-skip');
  const btnPlace = document.getElementById('btn-place');
  if (btnPlace) btnPlace.disabled = true;
  _setStatus(t('pvp.status.choosePlacement'), '');
}

// ══════════════════════════════════════════════════════════════
// ПЕРЕКЛЮЧЕННЯ ОРІЄНТАЦІЇ
// ══════════════════════════════════════════════════════════════
function _toggleOrient() {
  orient = orient === 'h' ? 'v' : 'h';
  const btnOrient = document.getElementById('btn-orient');
  if (btnOrient) btnOrient.textContent = orient === 'h' ? t('pvp.orient.vertical') : t('pvp.orient.horizontal');
  if (GS && GS.dice) _updateRectLabel(GS.dice);
  // Перераховуємо прев'ю для поточної позиції курсора
  if (preview && pc) {
    const cr = preview.r + Math.floor(preview.h / 2);
    const cc = preview.c + Math.floor(preview.w / 2);
    _updatePreview(cr, cc);
  }
}

// ══════════════════════════════════════════════════════════════
// АНІМАЦІЯ КУБИКІВ
// ══════════════════════════════════════════════════════════════
function _animDice(dice) {
  const d1 = document.getElementById('die1');
  const d2 = document.getElementById('die2');
  if (!d1 || !d2) return;
  d1.classList.add('rolling');
  d2.classList.add('rolling');
  setTimeout(() => {
    d1.classList.remove('rolling');
    d2.classList.remove('rolling');
  }, 420);
  d1.textContent = dice[0];
  d2.textContent = dice[1];
}

// ══════════════════════════════════════════════════════════════
// ПІДПИС РОЗМІРУ ПРЯМОКУТНИКА
// ══════════════════════════════════════════════════════════════
function _updateRectLabel(dice) {
  const w = orient === 'h' ? dice[1] : dice[0];
  const h = orient === 'h' ? dice[0] : dice[1];
  _setEl('rect-label', `${w}×${h}`);
  _setEl('pts-label', dice[0] * dice[1]);
}

// ══════════════════════════════════════════════════════════════
// РЕНДЕР ТАБЛИЦІ РАХУНКІВ
// ══════════════════════════════════════════════════════════════
function _renderScoreboard(gs) {
  // Мобільні картки зверху
  const sb = document.getElementById('scoreboard');
  if (sb) {
    sb.innerHTML = '';
    players.forEach((p, i) => {
      const card = document.createElement('div');
      card.className = 'score-card' + (i === gs.currentPlayer ? ' active' : '');
      card.style.borderColor = i === gs.currentPlayer ? COLORS[i] : 'var(--border)';
      const hist = (gs.history[i] || []).slice(-4).join(', ');
      card.innerHTML =
        `<div class="sc-name"><div class="color-dot" style="background:${COLORS[i]}"></div>${escapeHtml(p.name)}</div>` +
        `<div class="sc-score" style="color:${COLORS[i]}">${gs.scores[i]}</div>` +
        `<div class="sc-history">${hist || '—'}</div>`;
      sb.appendChild(card);
    });
  }

  // Бічна панель — відсортована за рахунком
  const ss = document.getElementById('side-scores');
  if (ss) {
    ss.innerHTML = '';
    const sorted = players
      .map((p, i) => ({ p, i }))
      .sort((a, b) => gs.scores[b.i] - gs.scores[a.i]);
    sorted.forEach(({ p, i }) => {
      const row = document.createElement('div');
      row.className = 'side-score-row';
      row.innerHTML =
        `<div class="color-dot" style="background:${COLORS[i]}"></div>` +
        `<div class="side-score-name">${escapeHtml(p.name)}</div>` +
        `<div class="side-score-val" style="color:${COLORS[i]}">${gs.scores[i]}</div>`;
      ss.appendChild(row);
    });
  }
}

// ══════════════════════════════════════════════════════════════
// БОНУСНІ ПОДІЇ (міна / блок / обидва)
// ══════════════════════════════════════════════════════════════
function _handleBonus(event, pIdx) {
  if (!event) return;
  const pname = players[pIdx]?.name || t('pvp.defaultPlayer');

  if (event.type === 'mine') {
    toast('💣', t('pvp.toast.mineTitle'), t('pvp.toast.mineDetail', { name: pname, cells: event.destroyed?.length || 0 }), 'var(--mine)');
    if (event.destroyed) _flashCells(event.destroyed);
  } else if (event.type === 'block') {
    toast('⭐', t('pvp.toast.blockTitle'), t('pvp.toast.blockDetail', { name: pname, cells: event.extra }), 'var(--block)');
  } else if (event.type === 'both') {
    toast('💣⭐', t('pvp.toast.collisionTitle'), t('pvp.toast.collisionDetail'));
  }
}

// ══════════════════════════════════════════════════════════════
// АНІМАЦІЯ ПІДРИВ КЛІТИНОК (міна)
// ══════════════════════════════════════════════════════════════
function _flashCells(cells) {
  if (!pc || !GS) return;
  let f = 6;

  function tick() {
    pc.draw();
    if (f % 2 === 0) {
      const ctx = pc.ctx;
      cells.forEach((idx) => {
        const r = Math.floor(idx / GS.side);
        const c = idx % GS.side;
        const { x, y, s } = pc.xy(r, c);
        ctx.fillStyle = 'rgba(255,80,80,.72)';
        ctx.fillRect(x, y, s, s);
      });
    }
    f--;
    if (f > 0) requestAnimationFrame(tick);
    else pc.draw();
  }

  requestAnimationFrame(tick);
}

// ══════════════════════════════════════════════════════════════
// ЕКРАН РЕЗУЛЬТАТІВ
// ══════════════════════════════════════════════════════════════
function _showEnd(gs) {
  show('end-screen');
  const sorted = players
    .map((p, i) => ({
      name:  p.name,
      score: gs.scores[i],
      cells: gs.cells?.[i] || 0,
      color: COLORS[i],
    }))
    .sort((a, b) => b.score - a.score);

  const endTitle = document.getElementById('end-title');
  if (endTitle) endTitle.textContent = t('pvp.end.winner', { name: sorted[0].name });

  const medals = ['🥇', '🥈', '🥉'];
  const list   = document.getElementById('results-list');
  if (list) {
    list.innerHTML = '';
    sorted.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'result-row' + (i === 0 ? ' winner' : '');
      row.innerHTML =
        `<div>` +
        `  <div class="rr-name"><div class="color-dot" style="background:${p.color}"></div>${medals[i] || ''}${escapeHtml(p.name)}</div>` +
        `  <div class="rr-detail">${t('pvp.end.cellsDetail', { count: p.cells })}</div>` +
        `</div>` +
        `<div class="rr-score" style="color:${p.color}">${p.score}</div>`;
      list.appendChild(row);
    });
  }
}

// ══════════════════════════════════════════════════════════════
// ДОПОМІЖНІ ФУНКЦІЇ
// ══════════════════════════════════════════════════════════════

/** Чи зараз хід цього гравця? */
function _isMyTurn() {
  return GS !== null && GS.phase !== 'finished' && GS.currentPlayer === myIdx;
}

/** Встановлює textContent елемента. */
function _setEl(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/** Встановлює textContent і style елемента. */
function _setElStyle(id, text, styles = {}) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  Object.assign(el.style, styles);
}

/** Робить елемент видимим (знімає style.display). */
function _showEl(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = '';
}

/** Ховає елемент. */
function _hideEl(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'none';
}

/** Виводить помилку в меню. */
function _menuErr(msg) {
  const el = document.getElementById('menu-err');
  if (!el) return;
  snack(msg, 'bad');
  el.textContent = msg;
  setTimeout(() => { el.textContent = ''; }, 3000);
}

/** Встановлює статусне повідомлення в панелі дій. */
function _setStatus(text, kind) {
  const el = document.getElementById('status-msg');
  if (!el) return;
  el.textContent  = text;
  el.className    = 'status-msg' + (kind ? ` ${kind}` : '');
}
