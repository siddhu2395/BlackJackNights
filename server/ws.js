'use strict';
const { WebSocketServer } = require('ws');
const auth = require('./auth');
const manager = require('./manager');
const { stmts } = require('./db');
const { GameError } = require('./game');

// gameId -> Set<ws>
const rooms = new Map();

function connectedIds(gameId) {
  const set = new Set();
  for (const ws of rooms.get(gameId) || []) if (ws.readyState === ws.OPEN) set.add(ws.user.id);
  return set;
}

function send(ws, obj) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); }

function broadcast(game) {
  const room = rooms.get(game.id);
  if (!room) return;
  if (game.status === 'closed') {
    const payload = JSON.stringify({ type: 'closed', by: game.closedBy === 'system' ? 'system' : 'player' });
    for (const ws of room) { if (ws.readyState === ws.OPEN) { ws.send(payload); ws.close(); } }
    rooms.delete(game.id);
    return;
  }
  const view = game.view(connectedIds(game.id));
  const payload = JSON.stringify({ type: 'state', game: view });
  for (const ws of room) if (ws.readyState === ws.OPEN) ws.send(payload);
}

function attach(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const user = auth.playerFromRequest(req);
    if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    const gameId = url.searchParams.get('game');
    wss.handleUpgrade(req, socket, head, ws => {
      ws.user = user;
      ws.gameId = gameId;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', ws => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const game = manager.get(ws.gameId);
    if (!game) {
      const row = stmts.gameById.get(ws.gameId || '');
      send(ws, row ? { type: 'ended', id: row.id } : { type: 'error', message: 'Game not found.', fatal: true });
      ws.close();
      return;
    }
    if (!rooms.has(game.id)) rooms.set(game.id, new Set());
    rooms.get(game.id).add(ws);
    broadcast(game);

    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Bad message.' }); }
      if (msg.type === 'ping') return send(ws, { type: 'pong' });
      try {
        if (msg.type === 'invite') {
          const target = stmts.playerById.get(msg.playerId || '');
          if (!target) throw new GameError('Player not found.');
          msg.player = { id: target.id, name: target.name };
        }
        manager.act(ws.gameId, ws.user, msg);
      } catch (e) {
        if (e instanceof GameError) send(ws, { type: 'error', message: e.message });
        else { console.error(e); send(ws, { type: 'error', message: 'Something went wrong on the server.' }); }
      }
    });

    ws.on('close', () => {
      const room = rooms.get(ws.gameId);
      if (!room) return;
      room.delete(ws);
      if (room.size === 0) rooms.delete(ws.gameId);
      else { const g = manager.get(ws.gameId); if (g) broadcast(g); }
    });
  });

  manager.onChange(game => {
    broadcast(game);
    if (game.status === 'ended') {
      // Give clients the final state, then release the room.
      setTimeout(() => rooms.delete(game.id), 1000).unref();
    }
  });

  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000).unref();

  return wss;
}

module.exports = { attach };
