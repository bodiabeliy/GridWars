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
  fmtDuration,
} from './core.js';
import { t, fmtRelative } from './i18n.js';
import {
  MAX_QUEUE,
  initOfflineQueue,
  queueMatch,
  listQueue,
  discardRecord,
  flushQueue,
  onQueueChange,
  lastSummary,
  isOnline,
  noteNetworkOk,
  noteNetworkFail,
  uuid,
} from './offlineQueue.js';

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

// Локальний матч із ботом. Живе повністю в браузері й розмовляє з UI
// тими самими повідомленнями, що й сервер, — тому весь екран гри,
// табло й анімації працюють без жодної правки.
let local = null;
let localTimers = [];

// Скільки чекаємо на кімнату від сервера, перш ніж визнати його
// недоступним. 2.5 с — вище за будь-яке живе рукостискання і нижче за
// поріг, на якому гравець вирішує, що гра зависла.
const WS_GRACE_MS = 2500;
let wsGrace = null;

// Підсумок останнього матчу з ботом — його показує екран результатів.
let botOutcome = null;

/**
 * Частка очок за матч із ботом. Число тут ЛИШЕ для тексту в інтерфейсі:
 * рахує й множить сервер, клієнт не пропонує йому жодних чисел.
 */
const BOT_COEFF_PCT = 65;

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
  _buildOfflineUi();

  // Черга піднімається разом із режимом: у ній може лежати вчорашній
  // матч, зіграний у літаку.
  initOfflineQueue({
    endpoint: '/api/pvp/bot/result',
    headers: () => {
      const h = {};
      if (state.token) h['X-Player-Token'] = state.token;
      if (state.profile?.name) h['X-Player-Name'] = encodeURIComponent(state.profile.name);
      return h;
    },
  });
  onQueueChange(_renderOfflineUi);

  // При відкритті ігрового екрана підганяємо розміри полотна
  onScreen('game-screen', () => {
    if (pc) pc.fit();
  });

  // При відкритті меню — заповнюємо ім'я з профілю
  onScreen('menu-screen', () => {
    _prefillNames();
    _renderOfflineUi();
    flushQueue('menu');
  });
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
// ══════════════════════════════════════════════════════════════
function _canPlaceClient(r, c, w, h) {
  if (!GS) return false;
  return canPlace(GS.grid, GS.side, r, c, w, h, myIdx);
}

// ══════════════════════════════════════════════════════════════
// ПІДПИСКА НА СОКЕТ
// ══════════════════════════════════════════════════════════════
function _subscribeSocket() {
  onSocketMessage((msg) => {
    // Відкритий сокет — це доведений зв'язок, а не здогад navigator.onLine.
    if (msg.type === '_open') noteNetworkOk();
    if (msg.type === '_close' && !local) noteNetworkFail();
    // Поки триває локальний матч, сервер для нас не існує: пізня
    // відповідь на створення кімнати не має підмінити гру, що вже йде.
    if (local && msg.type !== '_open' && msg.type !== '_close') return;
    _onMessage(msg);
  });
}

function _onMessage(msg) {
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
      _cancelWsGrace();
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
      // Матч із ботом на сервері теж коштує 65%, просто рахунок і чергу
      // веде він сам — тут лишається чесно про це сказати.
      if (!local) botOutcome = players.some((p) => p.isBot) ? { state: 'server' } : null;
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

/**
 * Запускає гру з ботом.
 *
 * Онлайн поведінка лишається як була — матч веде сервер. Без мережі той
 * самий матч грається в браузері, бо єдина річ, заради якої тут потрібен
 * сервер, — це підрахунок і рейтинг, а вони можуть почекати.
 */
function _startBot() {
  const name    = document.getElementById('bot-name')?.value.trim() || state.profile?.name || t('pvp.defaultPlayer');
  const rounds  = +(document.getElementById('bot-rounds')?.value) || 10;
  const botName = t('pvp.defaultBot');

  if (!isOnline()) {
    _startLocalMatch({ name, rounds, botName, reason: 'offline' });
    return;
  }

  isHost = true;
  roomCode = '';
  _sendOrQueue({ type: 'create_room', name, rounds, withBot: true, botName });

  // navigator.onLine каже «інтерфейс є», а не «сервер відповідає»: за
  // captive portal він завжди true. Невдале рукостискання — це вже факт,
  // тож не дочекались кімнати — граємо локально й кажемо про це прямо.
  _cancelWsGrace();
  wsGrace = setTimeout(() => {
    wsGrace = null;
    if (local || roomCode) return;
    noteNetworkFail();
    _startLocalMatch({ name, rounds, botName, reason: 'unreachable' });
  }, WS_GRACE_MS);
}

function _cancelWsGrace() {
  if (wsGrace) clearTimeout(wsGrace);
  wsGrace = null;
}

/** Залишає кімнату/гру і повертається до меню. */
function _doLeave() {
  _cancelWsGrace();
  if (local) _teardownLocal();
  // Закриваємо сокет лише якщо він відкритий
  else if (state.ws && state.ws.readyState === 1) state.ws.close();
  show('menu-screen');
}

/** Копіює код кімнати у буфер обміну. */
function _copyCode() {
  if (!roomCode) return;
  navigator.clipboard.writeText(roomCode).then(() => {
    toast('📋', t('pvp.toast.copiedCode'), roomCode);
  });
}

/**
 * Єдина точка виходу дій гравця. Локальний матч приймає ті самі
 * повідомлення, що й сервер, тому решта коду не знає, де саме йде гра.
 */
function _send(msg) {
  if (local) return _localHandle(msg);
  return wsSend(msg);
}

/** Надсилає кидок кубиків. */
function _sendRoll() {
  _send({ type: 'roll_dice' });
}

/** Пропускає хід. */
function _sendSkip() {
  _send({ type: 'skip_turn' });
}

/** Ставить прямокутник на поле. */
function _sendPlace() {
  if (!preview || !preview.valid) {
    _setStatus(t('pvp.status.noPreview'), 'warn');
    return;
  }
  _send({ type: 'place', r: preview.r, c: preview.c, w: preview.w, h: preview.h });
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
  _renderMatchBadge();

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
  _renderEndNote();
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
// ПРАВИЛА ГРИ — ДЗЕРКАЛО src/gameCore.js
//
// gameCore — CommonJS для Node, браузер його не імпортує, а збірки в
// проєкті немає. Тому правила відтворені тут один в один, як це вже
// зроблено в test/build-demo.js для щоденного виклику. Будь-яка правка
// gameCore.js має повторитись у цьому блоці, інакше сервер відхилить
// переграний матч — і саме тому відхилить голосно, а не мовчки.
// ══════════════════════════════════════════════════════════════
const BONUS_MINE = 'mine';
const BONUS_BLOCK = 'block';

function calcGridSide(nP, nR) {
  const needed = nP * nR * 14 * 1.7;
  let side = Math.ceil(Math.sqrt(needed));
  if (side % 2 === 0) side++;
  return Math.max(20, side);
}

function calcBonusCount(side, nP) {
  return Math.max(4, Math.floor(((side * side) / 36) * nP));
}

function generateBonusZones(side, nP, rnd) {
  const total = calcBonusCount(side, nP);
  const mines = Math.round(total * 0.66);
  const placed = new Set();
  const result = {};
  let m = 0;
  let guard = 0;
  while (placed.size < total && guard++ < total * 200) {
    const idx = Math.floor(rnd() * side * side);
    if (placed.has(idx)) continue;
    placed.add(idx);
    result[idx] = m < mines ? BONUS_MINE : BONUS_BLOCK;
    if (m < mines) m++;
  }
  return result;
}

function canPlace(grid, side, r, c, w, h, playerIdx) {
  if (!Number.isInteger(r) || !Number.isInteger(c)) return false;
  if (r < 0 || c < 0 || r + h > side || c + w > side) return false;
  for (let dr = -1; dr <= h; dr++) {
    for (let dc = -1; dc <= w; dc++) {
      const pr = r + dr;
      const pc_ = c + dc;
      if (pr < 0 || pr >= side || pc_ < 0 || pc_ >= side) continue;
      const idx = pr * side + pc_;
      const inRect = dr >= 0 && dr < h && dc >= 0 && dc < w;
      if (inRect) {
        if (grid[idx] >= 0) return false;
      } else {
        const owner = grid[idx];
        if (owner >= 0 && owner !== playerIdx) return false;
      }
    }
  }
  return true;
}

function applyPlacement(gs, playerIdx, r, c, w, h) {
  const { grid, bonusMap, side, scores, cells } = gs;
  const basePts = gs.dice[0] * gs.dice[1];
  const placed = [];
  let hitMine = false;
  let hitBlock = false;

  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      const idx = (r + dr) * side + (c + dc);
      placed.push(idx);
      if (bonusMap[idx] === BONUS_MINE) hitMine = true;
      if (bonusMap[idx] === BONUS_BLOCK) hitBlock = true;
    }
  }

  placed.forEach((idx) => {
    grid[idx] = playerIdx;
    delete bonusMap[idx];
  });

  let finalCells = w * h;
  let finalPts = basePts;
  let event = null;

  if (hitMine && hitBlock) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach((idx) => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts = basePts - 10;
    event = { type: 'both', destroyed: placed.slice(-n) };
  } else if (hitMine) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach((idx) => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts = basePts - 10;
    event = { type: 'mine', destroyed: placed.slice(-n) };
  } else if (hitBlock) {
    let extra = 0;
    for (let dr = -1; dr <= h; dr++) {
      for (let dc = -1; dc <= w; dc++) {
        const isBorder = dr === -1 || dr === h || dc === -1 || dc === w;
        if (!isBorder) continue;
        const pr = r + dr;
        const pc_ = c + dc;
        if (pr < 0 || pr >= side || pc_ < 0 || pc_ >= side) continue;
        const idx = pr * side + pc_;
        if (grid[idx] === -1) {
          let okCell = true;
          for (let er = -1; er <= 1 && okCell; er++) {
            for (let ec = -1; ec <= 1 && okCell; ec++) {
              if (pr + er < 0 || pr + er >= side || pc_ + ec < 0 || pc_ + ec >= side) continue;
              const ni = (pr + er) * side + (pc_ + ec);
              if (grid[ni] >= 0 && grid[ni] !== playerIdx) okCell = false;
            }
          }
          if (okCell) {
            grid[idx] = playerIdx;
            delete bonusMap[idx];
            extra++;
          }
        }
      }
    }
    finalCells = w * h + extra;
    finalPts = basePts + 5;
    event = { type: 'block', extra };
  }

  scores[playerIdx] += finalPts;
  cells[playerIdx] = (cells[playerIdx] || 0) + finalCells;
  gs.history[playerIdx].push(finalPts);

  return { finalPts, finalCells, event, placed };
}

/**
 * Вибір ходу бота. Відрізняється від gameCore.findBestMove одним: замість
 * Math.random сюди подається засіяний потік. Інакше матч неможливо
 * переграти на сервері — а без переграння клієнту довелося б вірити.
 */
function findBestMove(grid, side, d1, d2, playerIdx, rnd) {
  let best = null;
  let bestScore = -Infinity;
  const orientations = d1 !== d2 ? [[d1, d2], [d2, d1]] : [[d1, d2]];

  for (const [h, w] of orientations) {
    for (let r = 0; r <= side - h; r++) {
      for (let c = 0; c <= side - w; c++) {
        if (!canPlace(grid, side, r, c, w, h, playerIdx)) continue;
        let score = d1 * d2;
        for (let dr = -1; dr <= h; dr++) {
          for (let dc = -1; dc <= w; dc++) {
            const pr = r + dr;
            const pc_ = c + dc;
            if (pr < 0 || pr >= side || pc_ < 0 || pc_ >= side) continue;
            const inRect = dr >= 0 && dr < h && dc >= 0 && dc < w;
            if (!inRect && grid[pr * side + pc_] === playerIdx) score += 3;
          }
        }
        const cx = c + w / 2 - side / 2;
        const cy = r + h / 2 - side / 2;
        score -= (Math.abs(cx) + Math.abs(cy)) * 0.1;
        score += rnd() * 2;
        if (score > bestScore) {
          bestScore = score;
          best = { r, c, w, h };
        }
      }
    }
  }
  return best;
}

// ══════════════════════════════════════════════════════════════
// ДЕТЕРМІНОВАНИЙ PRNG — ДЗЕРКАЛО src/rng.js
//
// Той самий xfnv1a + mulberry32, що й на сервері: інакше «переграй мій
// матч за цим зерном» не має сенсу.
// ══════════════════════════════════════════════════════════════
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function rngFor(key) {
  return mulberry32(hashSeed(String(key)));
}

// ══════════════════════════════════════════════════════════════
// ЛОКАЛЬНИЙ МАТЧ ІЗ БОТОМ
//
// Кожен потік випадковості засівається окремим ключем із номером ходу:
// `<seed>:dice:7`, `<seed>:bot:7`. Так перевірка на сервері не залежить
// від того, скільки чисел спожив попередній хід, — розсинхрон в одному
// ході не псує всі наступні й одразу видно, який саме хід не збігся.
// ══════════════════════════════════════════════════════════════
function diceFor(seed, turnNo) {
  const rnd = rngFor(`${seed}:dice:${turnNo}`);
  return [1 + Math.floor(rnd() * 6), 1 + Math.floor(rnd() * 6)];
}

function _later(fn, ms) {
  const id = setTimeout(() => {
    localTimers = localTimers.filter((x) => x !== id);
    fn();
  }, ms);
  localTimers.push(id);
  return id;
}

function _teardownLocal() {
  localTimers.forEach(clearTimeout);
  localTimers = [];
  local = null;
}

/** Локальний аналог publicGameState: UI отримує копію, а не живий стан. */
function _localState() {
  const gs = local.gs;
  return {
    side: gs.side,
    nP: gs.nP,
    nR: gs.nR,
    grid: gs.grid.slice(),
    scores: gs.scores.slice(),
    cells: gs.cells.slice(),
    history: gs.history.map((h) => h.slice()),
    currentPlayer: gs.currentPlayer,
    currentRound: gs.currentRound,
    dice: gs.dice.slice(),
    phase: gs.phase,
    players: local.players.map((p) => ({
      id: p.id,
      name: p.name,
      colorIdx: p.colorIdx,
      isBot: !!p.isBot,
      connected: true,
    })),
  };
}

function _emit(msg) {
  _onMessage(msg);
}

/**
 * Кожен хід лягає в журнал повністю — і кидок, і координати. Кидок
 * сервер виведе із зерна сам, але надісланий поруч він перетворює
 * розсинхрон із тихої різниці в балах на явну помилку перевірки.
 */
function _recordMove(move) {
  const gs = local.gs;
  local.moves.push({
    n: gs.turnNo,
    slot: move.slot,
    type: move.type,
    dice: gs.dice.slice(),
    r: move.r ?? null,
    c: move.c ?? null,
    w: move.w ?? null,
    h: move.h ?? null,
    at: Date.now(),
  });
}

function _startLocalMatch({ name, rounds, botName, reason }) {
  const sum = lastSummary();
  if (sum.total >= MAX_QUEUE) {
    _menuErr(t('pvp.sync.queueFull', { max: MAX_QUEUE }));
    return;
  }

  _teardownLocal();
  const nP = 2;
  const nR = Math.min(30, Math.max(3, rounds || 10));
  const side = calcGridSide(nP, nR);
  const seed = `bot:${Date.now().toString(36)}:${uuid().slice(0, 13)}`;
  const zoneRnd = rngFor(`${seed}:zones`);

  local = {
    seed,
    key: uuid(),
    startedAt: Date.now(),
    moves: [],
    players: [
      { id: 'me', name, colorIdx: 0 },
      { id: 'bot', name: botName, colorIdx: 1, isBot: true },
    ],
    gs: {
      side,
      nP,
      nR,
      grid: new Array(side * side).fill(-1),
      bonusMap: generateBonusZones(side, nP, zoneRnd),
      scores: [0, 0],
      cells: [0, 0],
      history: [[], []],
      currentPlayer: 0,
      currentRound: 1,
      turnsDone: 0,
      turnNo: 0,
      dice: [0, 0],
      phase: 'roll',
    },
  };

  myId = 'me';
  myIdx = 0;
  roomCode = '';
  isHost = true;
  botOutcome = null;

  _emit({ type: 'game_started', gameState: _localState() });
  snack(reason === 'unreachable' ? t('pvp.bot.serverUnreachable') : t('pvp.bot.offlineStarted'), 'warn');
}

function _localHandle(msg) {
  if (!local) return false;
  const gs = local.gs;

  switch (msg.type) {
    case 'roll_dice': {
      if (gs.currentPlayer !== 0 || gs.phase !== 'roll') return true;
      gs.dice = diceFor(local.seed, gs.turnNo);
      gs.phase = 'place';
      _emit({ type: 'dice_rolled', dice: gs.dice, player: 0, gameState: _localState() });
      return true;
    }

    case 'place': {
      if (gs.currentPlayer !== 0 || gs.phase !== 'place') return true;
      const { r, c, w, h } = msg;
      const valid =
        (w === gs.dice[1] && h === gs.dice[0]) || (w === gs.dice[0] && h === gs.dice[1]);
      if (!valid || !canPlace(gs.grid, gs.side, r, c, w, h, 0)) {
        _emit({ type: 'error', message: t('pvp.status.noPreview') });
        return true;
      }
      const result = applyPlacement(gs, 0, r, c, w, h);
      _recordMove({ slot: 0, type: 'place', r, c, w, h });
      gs.phase = 'roll';
      _emit({ type: 'placed', player: 0, r, c, w, h, result, gameState: _localState() });
      _localAdvance();
      return true;
    }

    case 'skip_turn': {
      if (gs.currentPlayer !== 0) return true;
      gs.history[0].push(0);
      _recordMove({ slot: 0, type: 'skip' });
      _emit({ type: 'skipped', player: 0, gameState: _localState() });
      _localAdvance();
      return true;
    }

    default:
      return false;
  }
}

/** Хід бота з тими самими паузами, що й на сервері, — щоб відчувалось однаково. */
function _localBotTurn() {
  const gs = local.gs;
  if (gs.currentPlayer !== 1) return;

  _later(() => {
    if (!local || local.gs.phase === 'finished') return;
    gs.dice = diceFor(local.seed, gs.turnNo);
    _emit({ type: 'dice_rolled', dice: gs.dice, player: 1 });

    _later(() => {
      if (!local) return;
      const rnd = rngFor(`${local.seed}:bot:${gs.turnNo}`);
      const move = findBestMove(gs.grid, gs.side, gs.dice[0], gs.dice[1], 1, rnd);
      if (move) {
        const result = applyPlacement(gs, 1, move.r, move.c, move.w, move.h);
        _recordMove({ slot: 1, type: 'place', r: move.r, c: move.c, w: move.w, h: move.h });
        _emit({
          type: 'placed',
          player: 1,
          r: move.r,
          c: move.c,
          w: move.w,
          h: move.h,
          result,
          gameState: _localState(),
        });
      } else {
        gs.history[1].push(0);
        _recordMove({ slot: 1, type: 'skip' });
        _emit({ type: 'skipped', player: 1 });
      }
      _localAdvance();
    }, 1000);
  }, 800);
}

function _localAdvance() {
  const gs = local.gs;
  gs.turnsDone++;
  gs.turnNo++;
  if (gs.turnsDone >= gs.nP) {
    gs.turnsDone = 0;
    gs.currentRound++;
    if (gs.currentRound > gs.nR) {
      gs.phase = 'finished';
      const finished = _localState();
      _finishLocal();
      _emit({ type: 'game_over', gameState: finished, ranked: false, rp: null });
      return;
    }
  }
  gs.currentPlayer = (gs.currentPlayer + 1) % gs.nP;
  gs.phase = 'roll';
  _emit({ type: 'turn_start', gameState: _localState() });
  if (local.players[gs.currentPlayer].isBot) _localBotTurn();
}

/**
 * Складає запис матчу й кладе його в чергу.
 *
 * Рахунку в записі немає свідомо: сервер переграє ходи й порахує сам,
 * як це робить /api/daily/submit. Запис із власним рахунком фармився б
 * тривіально.
 */
function _finishLocal() {
  const gs = local.gs;
  const payload = {
    v: 1,
    mode: 'pvp_bot',
    idempotencyKey: local.key,
    seed: local.seed,
    seedSource: 'client',
    difficulty: 'normal',
    rounds: gs.nR,
    side: gs.side,
    offline: !isOnline(),
    players: local.players.map((p, i) => ({
      slot: i,
      kind: p.isBot ? 'bot' : 'human',
      name: p.name,
    })),
    moves: local.moves,
    startedAt: local.startedAt,
    finishedAt: Date.now(),
    tzOffset: new Date().getTimezoneOffset(),
  };

  botOutcome = { state: 'saving', offline: payload.offline };
  _teardownLocal();

  queueMatch(payload)
    .then((res) => {
      if (!res.ok) {
        botOutcome = { state: 'notqueued', reason: res.reason, limit: res.limit };
        _renderEndNote();
        return null;
      }
      botOutcome = { state: 'queued', persisted: res.persisted, id: res.id };
      _renderEndNote();
      return flushQueue('match-end');
    })
    .then((flushed) => {
      if (!flushed || botOutcome?.state !== 'queued') return;
      const mine = flushed.results.find((r) => r.id === botOutcome.id);
      if (mine) botOutcome = { state: 'sent', result: mine.data };
      _renderEndNote();
    })
    .catch((err) => {
      botOutcome = { state: 'notqueued', reason: err.message };
      _renderEndNote();
    });
}

// ══════════════════════════════════════════════════════════════
// ОФЛАЙН-ІНТЕРФЕЙС
//
// index.html належить оболонці, тому вся розмітка нижче будується
// з коду — так само, як це вже робить лобі й табло.
// ══════════════════════════════════════════════════════════════
function _buildOfflineUi() {
  const botTab = document.getElementById('tab-bot');
  const startBtn = document.getElementById('btn-start-bot');
  if (botTab && startBtn && !document.getElementById('pvp-bot-coeff')) {
    const note = document.createElement('div');
    note.className = 'auth-note';
    note.id = 'pvp-bot-coeff';
    note.style.marginBottom = '10px';
    note.innerHTML =
      `<b>${escapeHtml(t('pvp.bot.coeffTitle', { pct: BOT_COEFF_PCT }))}</b><br>` +
      escapeHtml(t('pvp.bot.coeffBody', { pct: BOT_COEFF_PCT }));
    botTab.insertBefore(note, startBtn);

    const net = document.createElement('div');
    net.className = 'small';
    net.id = 'pvp-bot-net';
    net.style.marginBottom = '10px';
    botTab.insertBefore(net, startBtn);
  }

  const menu = document.getElementById('menu-screen');
  const menuErr = document.getElementById('menu-err');
  if (menu && !document.getElementById('pvp-sync-panel')) {
    const panel = document.createElement('div');
    panel.className = 'card';
    panel.id = 'pvp-sync-panel';
    panel.style.display = 'none';
    panel.innerHTML =
      `<div class="card-title">${escapeHtml(t('pvp.sync.title'))}</div>` +
      '<div class="small muted" id="pvp-sync-line"></div>' +
      '<div id="pvp-sync-list" style="margin-top:8px"></div>' +
      '<div class="btn-row" style="margin-top:10px">' +
      `<button class="btn btn-outline btn-sm" id="pvp-sync-now">${escapeHtml(t('pvp.sync.now'))}</button>` +
      '</div>' +
      '<div class="status-msg" id="pvp-sync-status"></div>';
    menu.insertBefore(panel, menuErr || null);

    panel.querySelector('#pvp-sync-now').addEventListener('click', _manualSync);
    // Кнопок «прибрати» багато й вони перемальовуються — слухаємо список.
    panel.querySelector('#pvp-sync-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-discard]');
      if (!btn) return;
      discardRecord(btn.dataset.discard).then(() => {
        _setSyncStatus(t('pvp.sync.discarded'), 'warn');
      });
    });
  }

  const endScreen = document.getElementById('end-screen');
  const results = document.getElementById('results-list');
  if (endScreen && results && !document.getElementById('pvp-end-note')) {
    const note = document.createElement('div');
    note.className = 'auth-note';
    note.id = 'pvp-end-note';
    note.style.display = 'none';
    note.style.margin = '0 auto 14px';
    note.style.maxWidth = '520px';
    results.after(note);
  }

  const panelBox = document.getElementById('action-panel');
  if (panelBox && !document.getElementById('pvp-match-badge')) {
    const badge = document.createElement('div');
    badge.className = 'small';
    badge.id = 'pvp-match-badge';
    badge.style.display = 'none';
    badge.style.width = '100%';
    badge.style.color = 'var(--orange)';
    panelBox.appendChild(badge);
  }
}

/** Смужка в панелі дій: коефіцієнт видно під час матчу, а не лише після. */
function _renderMatchBadge() {
  const el = document.getElementById('pvp-match-badge');
  if (!el) return;
  const isBotMatch = local !== null || players.some((p) => p.isBot);
  if (!isBotMatch) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  el.textContent = local
    ? t('pvp.bot.badgeOffline', { pct: BOT_COEFF_PCT })
    : t('pvp.bot.badgeOnline', { pct: BOT_COEFF_PCT });
}

function _renderOfflineUi(sum = lastSummary()) {
  const net = document.getElementById('pvp-bot-net');
  if (net) {
    net.style.color = sum.online ? 'var(--dim)' : 'var(--orange)';
    net.textContent = sum.online ? '' : t('pvp.bot.offlineReady');
  }

  const panel = document.getElementById('pvp-sync-panel');
  if (!panel) return;
  if (!sum.total) {
    panel.style.display = 'none';
    return;
  }
  panel.style.display = '';
  const line = document.getElementById('pvp-sync-line');
  if (line) line.textContent = t('pvp.sync.pending', { count: sum.total });
  _renderSyncList();
}

function _renderSyncList() {
  const box = document.getElementById('pvp-sync-list');
  if (!box) return;
  listQueue().then((records) => {
    box.innerHTML = records.map((rec) => {
      const when = fmtRelative(rec.createdAt);
      const removable = rec.state === 'rejected' || rec.state === 'stalled';
      return (
        '<div class="score-line">' +
        `<span>${escapeHtml(t('pvp.sync.matchLabel', { when }))} ` +
        `<span class="tiny muted">${escapeHtml(_recordStateText(rec))}</span></span>` +
        (removable
          ? `<button class="btn btn-ghost btn-xs" data-discard="${escapeHtml(rec.id)}">${escapeHtml(t('pvp.sync.discard'))}</button>`
          : '') +
        '</div>'
      );
    }).join('');
  });
}

function _recordStateText(rec) {
  if (rec.state === 'rejected') return t('pvp.sync.itemRejected', { error: rec.lastError || '—' });
  if (rec.state === 'stalled') return t('pvp.sync.itemStalled', { count: rec.attempts });
  if (rec.code === 'account_required') return t('pvp.sync.itemAccount');
  if (rec.attempts > 0) {
    const left = Math.max(0, rec.nextAttemptAt - Date.now());
    return t('pvp.sync.itemRetry', { time: fmtDuration(left), error: rec.lastError || '—' });
  }
  return t('pvp.sync.itemPending');
}

function _manualSync() {
  const btn = document.getElementById('pvp-sync-now');
  if (btn) btn.disabled = true;
  _setSyncStatus(t('pvp.sync.syncing'), '');
  flushQueue('manual')
    .then((res) => {
      if (res.sent && !res.failed && !res.rejected) {
        _setSyncStatus(t('pvp.sync.done', { count: res.sent }), 'ok');
      } else if (res.rejected) {
        _setSyncStatus(t('pvp.sync.rejected', { count: res.rejected }), 'bad');
      } else if (res.offline) {
        _setSyncStatus(t('pvp.sync.offline'), 'warn');
      } else if (res.sent) {
        _setSyncStatus(t('pvp.sync.partial', { done: res.sent, total: res.sent + res.failed }), 'warn');
      } else {
        _setSyncStatus(t('pvp.sync.nothing'), '');
      }
    })
    .catch((err) => _setSyncStatus(t('pvp.sync.failed', { error: err.message }), 'bad'))
    .finally(() => {
      if (btn) btn.disabled = false;
      _renderOfflineUi();
    });
}

function _setSyncStatus(text, kind) {
  const el = document.getElementById('pvp-sync-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'status-msg' + (kind ? ` ${kind}` : '');
}

/** Підсумок під результатами: скільки коштує матч і що сталося з записом. */
function _renderEndNote() {
  const el = document.getElementById('pvp-end-note');
  if (!el) return;
  if (!botOutcome) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';

  const lines = [`<b>${escapeHtml(t('pvp.bot.endCoeff', { pct: BOT_COEFF_PCT }))}</b>`];
  if (botOutcome.state === 'server') {
    // Матч ішов на сервері: він уже все порахував, черга ні до чого.
  } else if (botOutcome.state === 'sent') {
    // Рахунок показуємо той, який повернув сервер, а не свій:
    // свого в клієнта немає й не має бути.
    const r = botOutcome.result || {};
    if (typeof r.score === 'number' && r.rp) {
      lines.push(escapeHtml(t('pvp.offline.endAcceptedRp', { score: r.score, rp: r.rp })));
    } else if (typeof r.score === 'number') {
      lines.push(escapeHtml(t('pvp.offline.endAccepted', { score: r.score })));
    } else {
      lines.push(escapeHtml(t('pvp.offline.endSent')));
    }
  } else if (botOutcome.state === 'queued') {
    lines.push(escapeHtml(t('pvp.offline.endQueued')));
    if (botOutcome.persisted === false) lines.push(escapeHtml(t('pvp.sync.storageUnavailable')));
  } else if (botOutcome.state === 'notqueued') {
    lines.push(
      botOutcome.reason === 'full'
        ? escapeHtml(t('pvp.sync.queueFull', { max: botOutcome.limit || MAX_QUEUE }))
        : escapeHtml(t('pvp.offline.endQueueFailed', { error: botOutcome.reason || '—' }))
    );
  } else {
    lines.push(escapeHtml(t('pvp.offline.endSaving')));
  }
  el.innerHTML = lines.join('<br>');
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
