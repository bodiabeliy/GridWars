'use strict';
/**
 * PvP-кімнати — наявний режим, винесений з server.js без змін у правилах.
 * Мультиплеєр має поводитись рівно так, як до розширення.
 */

const { randomUUID } = require('crypto');
const { WebSocket } = require('ws');
const rankings = require('./rankings');
const {
  calcGridSide,
  generateBonusZones,
  canPlace,
  applyPlacement,
  findBestMove,
} = require('./gameCore');

const rooms = {};
const clientRoom = new Map(); // ws -> { roomCode, playerId }

const MAX_PLAYERS = 6;

function genCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

// ═══════════════════════════════════════════════════════════════
// ЖИТТЄВИЙ ЦИКЛ
// ═══════════════════════════════════════════════════════════════
function createRoom(hostWs, hostName, settings) {
  let code = genCode();
  while (rooms[code]) code = genCode();
  const hostId = randomUUID();

  const room = {
    code,
    hostId,
    settings,
    phase: 'lobby',
    // ws._profileId ставить сервер із куки рукостискання — саме він
    // робить матч рейтинговим.
    players: [{
      id: hostId, name: hostName, ws: hostWs, colorIdx: 0, connected: true,
      profileId: hostWs?._profileId || null,
    }],
    gameState: null,
    createdAt: Date.now(),
  };

  if (settings.withBot) {
    room.players.push({
      id: 'bot',
      name: settings.botName || "Комп'ютер 🤖",
      ws: null,
      colorIdx: 1,
      connected: true,
      isBot: true,
    });
  }

  rooms[code] = room;
  clientRoom.set(hostWs, { roomCode: code, playerId: hostId });
  return { code, playerId: hostId };
}

function joinRoom(ws, code, name) {
  const room = rooms[code];
  if (!room) return { error: 'Кімнату не знайдено' };
  if (room.phase !== 'lobby') return { error: 'Гра вже розпочата' };
  if (room.players.length >= MAX_PLAYERS) return { error: 'Кімната заповнена' };

  const playerId = randomUUID();
  room.players.push({
    id: playerId, name, ws, colorIdx: room.players.length, connected: true,
    profileId: ws?._profileId || null,
  });
  clientRoom.set(ws, { roomCode: code, playerId });
  return { playerId };
}

function startGame(room) {
  const { settings, players } = room;
  const nP = players.length;
  const nR = settings.rounds;
  const side = calcGridSide(nP, nR);

  // Матч рейтинговий, лише якщо всі учасники — люди з акаунтами і їх
  // щонайменше двоє. Гра з ботом чи з гостем рейтингу не дає: інакше
  // очки фармилися б матчами проти самого себе.
  const humans = players.filter((p) => !p.isBot);
  room.ranked = humans.length >= 2
    && humans.every((p) => p.profileId)
    && !players.some((p) => p.isBot);

  room.gameState = {
    side,
    nP,
    nR,
    grid: new Array(side * side).fill(-1),
    bonusMap: generateBonusZones(side, nP),
    scores: new Array(nP).fill(0),
    cells: new Array(nP).fill(0),
    history: Array.from({ length: nP }, () => []),
    currentPlayer: 0,
    currentRound: 1,
    turnsDone: 0,
    dice: [0, 0],
    phase: 'roll',
  };
  room.phase = 'playing';
}

// ═══════════════════════════════════════════════════════════════
// ЗВ'ЯЗОК
// ═══════════════════════════════════════════════════════════════
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  room.players.forEach((p) => {
    if (p.ws && p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
  });
}

function sendTo(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function publicGameState(room) {
  const gs = room.gameState;
  return {
    side: gs.side,
    nP: gs.nP,
    nR: gs.nR,
    grid: gs.grid,
    scores: gs.scores,
    cells: gs.cells,
    history: gs.history,
    currentPlayer: gs.currentPlayer,
    currentRound: gs.currentRound,
    dice: gs.dice,
    phase: gs.phase,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      colorIdx: p.colorIdx,
      isBot: !!p.isBot,
      connected: p.connected,
    })),
  };
}

// ═══════════════════════════════════════════════════════════════
// ХІД БОТА
// ═══════════════════════════════════════════════════════════════
function scheduleBotTurn(room) {
  const gs = room.gameState;
  const botIdx = room.players.findIndex((p) => p.isBot);
  if (!gs || gs.currentPlayer !== botIdx) return;

  setTimeout(() => {
    if (!room.gameState || room.gameState.phase === 'finished') return;
    gs.dice = [Math.ceil(Math.random() * 6), Math.ceil(Math.random() * 6)];
    broadcast(room, { type: 'dice_rolled', dice: gs.dice, player: botIdx });

    setTimeout(() => {
      if (!room.gameState) return;
      const move = findBestMove(gs.grid, gs.side, gs.dice[0], gs.dice[1], botIdx);
      if (move) {
        const result = applyPlacement(gs, botIdx, move.r, move.c, move.w, move.h);
        broadcast(room, {
          type: 'placed',
          player: botIdx,
          r: move.r,
          c: move.c,
          w: move.w,
          h: move.h,
          result,
          gameState: publicGameState(room),
        });
      } else {
        gs.history[botIdx].push(0);
        broadcast(room, { type: 'skipped', player: botIdx });
      }
      advanceTurn(room);
    }, 1000);
  }, 800);
}

/**
 * Рейтингові очки за місце в матчі.
 *
 * Тут не можна брати таблицю зі щоденного виклику: за перемогу над одним
 * суперником не дають стільки ж, скільки за перше місце у світі. Тому
 * окрема невелика шкала плюс денна стеля в rankings.
 *
 * @returns {object|null} мапа playerId -> нараховані RP
 */
function awardMatchRp(room) {
  if (!room.ranked || room.rpAwarded) return null;
  room.rpAwarded = true;

  const gs = room.gameState;
  const standings = room.players
    .map((p, i) => ({ player: p, idx: i, score: gs.scores[i] || 0 }))
    .filter((row) => row.player.profileId)
    .sort((a, b) => b.score - a.score);

  const result = {};
  standings.forEach((row, i) => {
    const gained = rankings.awardPvpRp(row.player.profileId, i + 1, standings.length);
    result[row.player.id] = gained;
  });
  return result;
}

function advanceTurn(room) {
  const gs = room.gameState;
  gs.turnsDone++;
  if (gs.turnsDone >= gs.nP) {
    gs.turnsDone = 0;
    gs.currentRound++;
    if (gs.currentRound > gs.nR) {
      gs.phase = 'finished';
      room.phase = 'finished';
      const rp = awardMatchRp(room);
      broadcast(room, { type: 'game_over', gameState: publicGameState(room), ranked: room.ranked, rp });
      return;
    }
  }
  gs.currentPlayer = (gs.currentPlayer + 1) % gs.nP;
  gs.phase = 'roll';
  broadcast(room, { type: 'turn_start', gameState: publicGameState(room) });

  const nextPlayer = room.players[gs.currentPlayer];
  if (nextPlayer && nextPlayer.isBot) scheduleBotTurn(room);
}

// ═══════════════════════════════════════════════════════════════
// ОБРОБКА ПОВІДОМЛЕНЬ PvP
// ═══════════════════════════════════════════════════════════════
function handleMessage(ws, msg) {
  const ctx = clientRoom.get(ws);

  switch (msg.type) {
    case 'create_room': {
      const { name, rounds, withBot, botName } = msg;
      const result = createRoom(ws, name, {
        rounds: Math.min(30, Math.max(3, rounds || 10)),
        withBot: !!withBot,
        botName,
      });
      const room = rooms[result.code];
      sendTo(ws, { type: 'room_created', code: result.code, playerId: result.playerId });
      broadcast(room, {
        type: 'lobby_update',
        players: room.players.map((p) => ({ name: p.name, colorIdx: p.colorIdx, isBot: !!p.isBot })),
        code: result.code,
        settings: room.settings,
      });
      return true;
    }

    case 'join_room': {
      const { name, code } = msg;
      if (!code) return true;
      const upper = String(code).toUpperCase();
      const result = joinRoom(ws, upper, name);
      if (result.error) {
        sendTo(ws, { type: 'error', message: result.error });
        return true;
      }
      const room = rooms[upper];
      sendTo(ws, { type: 'room_joined', code: upper, playerId: result.playerId });
      broadcast(room, {
        type: 'lobby_update',
        players: room.players.map((p) => ({ name: p.name, colorIdx: p.colorIdx, isBot: !!p.isBot })),
        code: upper,
        settings: room.settings,
      });
      return true;
    }

    case 'start_game': {
      if (!ctx) return true;
      const room = rooms[ctx.roomCode];
      if (!room || room.hostId !== ctx.playerId) return true;
      if (room.phase !== 'lobby') return true;
      if (room.players.filter((p) => !p.isBot).length < 1) return true;
      startGame(room);
      broadcast(room, { type: 'game_started', gameState: publicGameState(room) });
      const first = room.players[0];
      if (first && first.isBot) scheduleBotTurn(room);
      return true;
    }

    case 'roll_dice': {
      if (!ctx) return true;
      const room = rooms[ctx.roomCode];
      if (!room || room.phase !== 'playing') return true;
      const gs = room.gameState;
      const pIdx = room.players.findIndex((p) => p.id === ctx.playerId);
      if (pIdx !== gs.currentPlayer || gs.phase !== 'roll') return true;
      gs.dice = [Math.ceil(Math.random() * 6), Math.ceil(Math.random() * 6)];
      gs.phase = 'place';
      broadcast(room, {
        type: 'dice_rolled',
        dice: gs.dice,
        player: pIdx,
        gameState: publicGameState(room),
      });
      return true;
    }

    case 'place': {
      if (!ctx) return true;
      const room = rooms[ctx.roomCode];
      if (!room || room.phase !== 'playing') return true;
      const gs = room.gameState;
      const pIdx = room.players.findIndex((p) => p.id === ctx.playerId);
      if (pIdx !== gs.currentPlayer || gs.phase !== 'place') return true;
      const { r, c, w, h } = msg;
      // Розміри мають відповідати кинутим кубикам — інакше клієнт міг би
      // надіслати 6x6 після кидка 1x1.
      const valid =
        (w === gs.dice[1] && h === gs.dice[0]) || (w === gs.dice[0] && h === gs.dice[1]);
      if (!valid || !canPlace(gs.grid, gs.side, r, c, w, h, pIdx)) {
        sendTo(ws, { type: 'error', message: 'Недопустима позиція' });
        return true;
      }
      const result = applyPlacement(gs, pIdx, r, c, w, h);
      gs.phase = 'roll';
      broadcast(room, {
        type: 'placed',
        player: pIdx,
        r,
        c,
        w,
        h,
        result,
        gameState: publicGameState(room),
      });
      advanceTurn(room);
      return true;
    }

    case 'skip_turn': {
      if (!ctx) return true;
      const room = rooms[ctx.roomCode];
      if (!room || room.phase !== 'playing') return true;
      const gs = room.gameState;
      const pIdx = room.players.findIndex((p) => p.id === ctx.playerId);
      if (pIdx !== gs.currentPlayer) return true;
      gs.history[pIdx].push(0);
      broadcast(room, { type: 'skipped', player: pIdx, gameState: publicGameState(room) });
      advanceTurn(room);
      return true;
    }

    default:
      return false; // не наше повідомлення — хай обробить інший модуль
  }
}

function handleDisconnect(ws) {
  const ctx = clientRoom.get(ws);
  if (!ctx) return;
  const room = rooms[ctx.roomCode];
  if (room) {
    const p = room.players.find((pl) => pl.id === ctx.playerId);
    if (p) {
      p.connected = false;
      p.ws = null;
    }
    broadcast(room, { type: 'player_disconnected', playerId: ctx.playerId });
  }
  clientRoom.delete(ws);
}

/** Прибирання покинутих кімнат — інакше вони накопичуються в пам'яті. */
function sweepRooms(maxAgeMs = 3 * 3600 * 1000) {
  const now = Date.now();
  for (const [code, room] of Object.entries(rooms)) {
    const anyConnected = room.players.some((p) => !p.isBot && p.connected);
    const stale = now - room.createdAt > maxAgeMs;
    if (!anyConnected && stale) delete rooms[code];
  }
}

module.exports = { rooms, handleMessage, handleDisconnect, sweepRooms };
