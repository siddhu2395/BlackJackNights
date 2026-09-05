'use strict';
// Holds live games in memory, persists every mutation to SQLite, restores on boot.
const { Game, GameError } = require('./game');
const { stmts, purge, HISTORY_DAYS } = require('./db');

const games = new Map();
const IDLE_HOURS = Number(process.env.IDLE_HOURS || 6);
const IDLE_MS = IDLE_HOURS * 3600 * 1000;
const listeners = new Set(); // called with (game) after every change

function persist(game) {
  stmts.upsertGame.run(
    game.id, game.code, game.hostId, game.status, game.createdAt, game.startedAt, game.endedAt, game.endedBy,
    JSON.stringify(game), game.summary ? JSON.stringify(game.summary) : null,
  );
}

function wire(game) {
  game.hooks.onRound = (g, round) => {
    stmts.insertRound.run(g.id, round.no, round.dealerId, JSON.stringify(round), Date.now());
  };
  games.set(game.id, game);
  return game;
}

function init() {
  const removed = purge();
  for (const row of stmts.liveGames.all()) {
    try { wire(Game.fromJSON(row.state)); } catch (e) { console.error('Could not restore game', e); }
  }
  console.log(`Restored ${games.size} live game(s); purged ${removed.endedRemoved} old game(s), ${removed.lobbiesRemoved} stale lobby(ies). History kept ${HISTORY_DAYS} days.`);
  setInterval(() => {
    const r = purge();
    if (r.endedRemoved || r.lobbiesRemoved) console.log('Purge:', r);
  }, 6 * 3600 * 1000).unref();
  setInterval(sweepIdle, 60 * 1000).unref();
  sweepIdle();
}

// Close anything nobody has touched for IDLE_HOURS.
function sweepIdle(now = Date.now()) {
  let n = 0;
  for (const game of [...games.values()]) {
    if (!game.isIdle(now, IDLE_MS)) continue;
    game.autoClose(`idle for ${IDLE_HOURS} hours`);
    finish(game);
    n++;
  }
  if (n) console.log(`Idle sweep closed ${n} table(s).`);
  return n;
}

// Persist or delete depending on where the game ended up, then tell clients.
function finish(game) {
  if (game.status === 'closed') { stmts.deleteGame.run(game.id); games.delete(game.id); }
  else { persist(game); if (game.status === 'ended') games.delete(game.id); }
  notify(game);
}

function create(host, settings) {
  let game;
  do { game = Game.create(host, settings); } while ([...games.values()].some(g => g.status !== 'ended' && g.code === game.code));
  wire(game);
  game.say(`${host.name} opened the table.`);
  persist(game);
  notify(game);
  return game;
}

function get(id) { return games.get(id) || null; }
function byCode(code) {
  code = String(code || '').trim().toUpperCase();
  return [...games.values()].find(g => g.code === code && g.status !== 'ended') || null;
}
function forPlayer(pid) {
  return [...games.values()].filter(g => g.status !== 'ended' && (g.players.some(p => p.id === pid && p.active) || g.invited.some(i => i.id === pid)));
}
function openLobbies() {
  return [...games.values()].filter(g => g.status === 'lobby');
}

function act(gameId, user, msg) {
  const game = games.get(gameId);
  if (!game) throw new GameError('Game not found.');
  game.act(user, msg);
  finish(game);
  return game;
}

function notify(game) { for (const fn of listeners) fn(game); }
function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

module.exports = { init, create, get, byCode, forPlayer, openLobbies, act, onChange, persist, sweepIdle, IDLE_HOURS };
