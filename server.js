const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');
const http = require('http');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, 'public')));

// ═══════════════════════════════════════════════════════
// ROOM STORE
// rooms[code] = { code, hostId, settings, players[], gameState, phase }
// ═══════════════════════════════════════════════════════
const rooms = {};
const clientRoom = new Map(); // ws -> { roomCode, playerId }

function genCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

// ═══════════════════════════════════════════════════════
// GAME LOGIC (shared with client)
// ═══════════════════════════════════════════════════════
const BONUS_MINE  = 'mine';
const BONUS_BLOCK = 'block';

function calcGridSide(nP, nR) {
  const needed = nP * nR * 14 * 1.7;
  let side = Math.ceil(Math.sqrt(needed));
  if (side % 2 === 0) side++;
  return Math.max(20, side);
}

function calcBonusCount(side, nP) {
  return Math.max(4, Math.floor((side * side) / 36 * nP));
}

function generateBonusZones(side, nP) {
  const total  = calcBonusCount(side, nP);
  const mines  = Math.round(total * 0.66);
  const placed = new Set();
  const result = {};
  let m = 0, b = 0;
  while (Object.keys(result).length < total) {
    const idx = Math.floor(Math.random() * side * side);
    if (placed.has(idx)) continue;
    placed.add(idx);
    result[idx] = m < mines ? BONUS_MINE : BONUS_BLOCK;
    m < mines ? m++ : b++;
  }
  return result;
}

function canPlace(grid, side, r, c, w, h, playerIdx) {
  if (r < 0 || c < 0 || r + h > side || c + w > side) return false;
  for (let dr = -1; dr <= h; dr++) {
    for (let dc = -1; dc <= w; dc++) {
      const pr = r + dr, pc = c + dc;
      if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
      const idx = pr * side + pc;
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

function findBestMove(grid, side, d1, d2, playerIdx, scores) {
  // Smart bot: score positions by territory gain + proximity to existing territory
  let best = null, bestScore = -Infinity;

  const orientations = d1 !== d2 ? [[d1,d2],[d2,d1]] : [[d1,d2]];

  for (const [h, w] of orientations) {
    for (let r = 0; r <= side - h; r++) {
      for (let c = 0; c <= side - w; c++) {
        if (!canPlace(grid, side, r, c, w, h, playerIdx)) continue;

        // Score: base pts + adjacency bonus (expand from existing territory)
        let score = d1 * d2;

        // Prefer positions adjacent to own territory
        for (let dr = -1; dr <= h; dr++) {
          for (let dc = -1; dc <= w; dc++) {
            const pr = r + dr, pc = c + dc;
            if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
            const inRect = dr >= 0 && dr < h && dc >= 0 && dc < w;
            if (!inRect && grid[pr * side + pc] === playerIdx) score += 3;
          }
        }

        // Prefer center-ish positions early game
        const cx = c + w / 2 - side / 2, cy = r + h / 2 - side / 2;
        score -= (Math.abs(cx) + Math.abs(cy)) * 0.1;

        // Add some randomness so bot isn't perfectly predictable
        score += Math.random() * 2;

        if (score > bestScore) { bestScore = score; best = { r, c, w, h }; }
      }
    }
  }
  return best;
}

function applyPlacement(gs, playerIdx, r, c, w, h) {
  const { grid, bonusMap, side, scores, cells } = gs;
  const basePts = gs.dice[0] * gs.dice[1];
  const placed = [];
  let hitMine = false, hitBlock = false;

  for (let dr = 0; dr < h; dr++) {
    for (let dc = 0; dc < w; dc++) {
      const idx = (r + dr) * side + (c + dc);
      placed.push(idx);
      if (bonusMap[idx] === BONUS_MINE)  hitMine  = true;
      if (bonusMap[idx] === BONUS_BLOCK) hitBlock = true;
    }
  }

  placed.forEach(idx => { grid[idx] = playerIdx; delete bonusMap[idx]; });

  let finalCells = w * h;
  let finalPts   = basePts;
  let event      = null;

  if (hitMine && hitBlock) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach(idx => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts   = basePts - 10;
    event = { type: 'both', destroyed: placed.slice(-n) };
  } else if (hitMine) {
    const n = Math.floor(placed.length / 2);
    placed.slice(-n).forEach(idx => { grid[idx] = -1; });
    finalCells = placed.length - n;
    finalPts   = basePts - 10;
    event = { type: 'mine', destroyed: placed.slice(-n) };
  } else if (hitBlock) {
    let extra = 0;
    for (let dr = -1; dr <= h; dr++) {
      for (let dc = -1; dc <= w; dc++) {
        const isBorder = (dr === -1 || dr === h || dc === -1 || dc === w);
        if (!isBorder) continue;
        const pr = r + dr, pc = c + dc;
        if (pr < 0 || pr >= side || pc < 0 || pc >= side) continue;
        const idx = pr * side + pc;
        if (grid[idx] === -1) {
          let ok = true;
          for (let er = -1; er <= 1 && ok; er++)
            for (let ec = -1; ec <= 1 && ok; ec++) {
              const ni = (pr+er)*side+(pc+ec);
              if (pr+er<0||pr+er>=side||pc+ec<0||pc+ec>=side) continue;
              if (grid[ni] >= 0 && grid[ni] !== playerIdx) ok = false;
            }
          if (ok) { grid[idx] = playerIdx; delete bonusMap[idx]; extra++; }
        }
      }
    }
    finalCells = w * h + extra;
    finalPts   = basePts + 5;
    event = { type: 'block', extra };
  }

  scores[playerIdx]  += finalPts;
  cells[playerIdx]   = (cells[playerIdx] || 0) + finalCells;
  gs.history[playerIdx].push(finalPts);

  return { finalPts, finalCells, event, placed };
}

// ═══════════════════════════════════════════════════════
// ROOM LIFECYCLE
// ═══════════════════════════════════════════════════════
function createRoom(hostWs, hostName, settings) {
  const code = genCode();
  const hostId = uuidv4();

  const room = {
    code,
    hostId,
    settings, // { rounds, withBot, botName }
    phase: 'lobby', // lobby | playing | finished
    players: [{
      id: hostId,
      name: hostName,
      ws: hostWs,
      colorIdx: 0,
      connected: true,
    }],
    gameState: null,
  };

  if (settings.withBot) {
    room.players.push({
      id: 'bot',
      name: settings.botName || 'Комп\u02bcютер 🤖',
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
  if (room.players.length >= 6) return { error: 'Кімната заповнена' };

  const playerId = uuidv4();
  room.players.push({
    id: playerId,
    name,
    ws,
    colorIdx: room.players.length,
    connected: true,
  });
  clientRoom.set(ws, { roomCode: code, playerId });
  return { playerId };
}

function startGame(room) {
  const { settings, players } = room;
  const nP   = players.length;
  const nR   = settings.rounds;
  const side = calcGridSide(nP, nR);

  room.gameState = {
    side,
    nP,
    nR,
    grid:      new Array(side * side).fill(-1),
    bonusMap:  generateBonusZones(side, nP),
    scores:    new Array(nP).fill(0),
    cells:     new Array(nP).fill(0),
    history:   Array.from({ length: nP }, () => []),
    currentPlayer: 0,
    currentRound:  1,
    turnsDone:     0,
    dice: [0, 0],
    phase: 'roll', // roll | place | finished
  };
  room.phase = 'playing';
}

// ═══════════════════════════════════════════════════════
// BROADCAST
// ═══════════════════════════════════════════════════════
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  room.players.forEach(p => {
    if (p.ws && p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
  });
}

function sendTo(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function publicGameState(room) {
  const gs = room.gameState;
  return {
    side: gs.side, nP: gs.nP, nR: gs.nR,
    grid: gs.grid,
    scores: gs.scores, cells: gs.cells,
    history: gs.history,
    currentPlayer: gs.currentPlayer,
    currentRound: gs.currentRound,
    dice: gs.dice,
    phase: gs.phase,
    players: room.players.map(p => ({ id: p.id, name: p.name, colorIdx: p.colorIdx, isBot: !!p.isBot, connected: p.connected })),
  };
}

// ═══════════════════════════════════════════════════════
// BOT TURN
// ═══════════════════════════════════════════════════════
function scheduleBotTurn(room) {
  const gs = room.gameState;
  const botIdx = room.players.findIndex(p => p.isBot);
  if (gs.currentPlayer !== botIdx) return;

  // Roll dice after short delay
  setTimeout(() => {
    if (!room.gameState || room.gameState.phase === 'finished') return;
    gs.dice = [Math.ceil(Math.random()*6), Math.ceil(Math.random()*6)];
    broadcast(room, { type: 'dice_rolled', dice: gs.dice, player: botIdx });

    // Find best move
    setTimeout(() => {
      if (!room.gameState) return;
      const move = findBestMove(gs.grid, gs.side, gs.dice[0], gs.dice[1], botIdx, gs.scores);
      if (move) {
        const result = applyPlacement(gs, botIdx, move.r, move.c, move.w, move.h);
        broadcast(room, {
          type: 'placed',
          player: botIdx,
          r: move.r, c: move.c, w: move.w, h: move.h,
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

// ═══════════════════════════════════════════════════════
// TURN ADVANCE
// ═══════════════════════════════════════════════════════
function advanceTurn(room) {
  const gs = room.gameState;
  gs.turnsDone++;
  if (gs.turnsDone >= gs.nP) {
    gs.turnsDone = 0;
    gs.currentRound++;
    if (gs.currentRound > gs.nR) {
      gs.phase = 'finished';
      room.phase = 'finished';
      broadcast(room, { type: 'game_over', gameState: publicGameState(room) });
      return;
    }
  }
  gs.currentPlayer = (gs.currentPlayer + 1) % gs.nP;
  gs.phase = 'roll';
  broadcast(room, { type: 'turn_start', gameState: publicGameState(room) });

  // If next player is bot
  const nextPlayer = room.players[gs.currentPlayer];
  if (nextPlayer && nextPlayer.isBot) scheduleBotTurn(room);
}

// ═══════════════════════════════════════════════════════
// MESSAGE HANDLER
// ═══════════════════════════════════════════════════════
wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    const ctx = clientRoom.get(ws);

    switch (msg.type) {

      case 'create_room': {
        const { name, rounds, withBot, botName } = msg;
        const result = createRoom(ws, name, { rounds: rounds||10, withBot: !!withBot, botName });
        sendTo(ws, { type: 'room_created', code: result.code, playerId: result.playerId });
        broadcast(rooms[result.code], {
          type: 'lobby_update',
          players: rooms[result.code].players.map(p => ({ name: p.name, colorIdx: p.colorIdx, isBot: !!p.isBot })),
          code: result.code,
          settings: rooms[result.code].settings,
        });
        break;
      }

      case 'join_room': {
        const { name, code } = msg;
        const result = joinRoom(ws, code.toUpperCase(), name);
        if (result.error) { sendTo(ws, { type: 'error', message: result.error }); return; }
        const room = rooms[code.toUpperCase()];
        sendTo(ws, { type: 'room_joined', code: code.toUpperCase(), playerId: result.playerId });
        broadcast(room, {
          type: 'lobby_update',
          players: room.players.map(p => ({ name: p.name, colorIdx: p.colorIdx, isBot: !!p.isBot })),
          code: code.toUpperCase(),
          settings: room.settings,
        });
        break;
      }

      case 'start_game': {
        if (!ctx) return;
        const room = rooms[ctx.roomCode];
        if (!room || room.hostId !== ctx.playerId) return;
        if (room.players.filter(p=>!p.isBot).length < 1) return;
        startGame(room);
        broadcast(room, { type: 'game_started', gameState: publicGameState(room) });
        // If first player is bot
        const first = room.players[0];
        if (first && first.isBot) scheduleBotTurn(room);
        break;
      }

      case 'roll_dice': {
        if (!ctx) return;
        const room = rooms[ctx.roomCode];
        if (!room || room.phase !== 'playing') return;
        const gs = room.gameState;
        const pIdx = room.players.findIndex(p => p.id === ctx.playerId);
        if (pIdx !== gs.currentPlayer || gs.phase !== 'roll') return;
        gs.dice = [Math.ceil(Math.random()*6), Math.ceil(Math.random()*6)];
        gs.phase = 'place';
        broadcast(room, { type: 'dice_rolled', dice: gs.dice, player: pIdx, gameState: publicGameState(room) });
        break;
      }

      case 'place': {
        if (!ctx) return;
        const room = rooms[ctx.roomCode];
        if (!room || room.phase !== 'playing') return;
        const gs = room.gameState;
        const pIdx = room.players.findIndex(p => p.id === ctx.playerId);
        if (pIdx !== gs.currentPlayer || gs.phase !== 'place') return;
        const { r, c, w, h } = msg;
        if (!canPlace(gs.grid, gs.side, r, c, w, h, pIdx)) {
          sendTo(ws, { type: 'error', message: 'Недопустима позиція' }); return;
        }
        const result = applyPlacement(gs, pIdx, r, c, w, h);
        gs.phase = 'roll';
        broadcast(room, { type: 'placed', player: pIdx, r, c, w, h, result, gameState: publicGameState(room) });
        advanceTurn(room);
        break;
      }

      case 'skip_turn': {
        if (!ctx) return;
        const room = rooms[ctx.roomCode];
        if (!room || room.phase !== 'playing') return;
        const gs = room.gameState;
        const pIdx = room.players.findIndex(p => p.id === ctx.playerId);
        if (pIdx !== gs.currentPlayer) return;
        gs.history[pIdx].push(0);
        broadcast(room, { type: 'skipped', player: pIdx, gameState: publicGameState(room) });
        advanceTurn(room);
        break;
      }
    }
  });

  ws.on('close', () => {
    const ctx = clientRoom.get(ws);
    if (ctx) {
      const room = rooms[ctx.roomCode];
      if (room) {
        const p = room.players.find(p => p.id === ctx.playerId);
        if (p) { p.connected = false; p.ws = null; }
        broadcast(room, { type: 'player_disconnected', playerId: ctx.playerId });
      }
      clientRoom.delete(ws);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🎮 Territory Game server on http://localhost:${PORT}`));
