'use strict';
const express = require('express');
const auth = require('./auth');
const manager = require('./manager');
const { stmts, HISTORY_DAYS } = require('./db');
const { GameError, DEFAULT_SETTINGS } = require('./game');

const router = express.Router();

function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
  next();
}

function gameCard(g, pid) {
  const me = g.players.find(p => p.id === pid);
  return {
    id: g.id, code: g.code, status: g.status, phase: g.phase, hostName: g.hostName, roundNo: g.roundNo,
    players: g.activePlayers().map(p => p.name), invited: !me && g.invited.some(i => i.id === pid),
    createdAt: g.createdAt, startedAt: g.startedAt, minBuyIn: g.settings.minBuyIn,
  };
}

// ----- auth -----
router.post('/auth', (req, res) => {
  const { name, pin } = req.body || {};
  if (!auth.validateName(name)) return res.status(400).json({ error: 'Name: 1-20 letters, numbers, spaces.' });
  if (!auth.validatePin(pin)) return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
  const row = stmts.playerByName.get(name.trim());
  if (!row) return res.json({ needsRegister: true, name: name.trim() });
  if (!auth.verifyPin(pin, row.pin_hash)) return res.status(401).json({ error: 'Wrong PIN for that name.' });
  auth.issueSession(req, res, row.id);
  res.json({ user: { id: row.id, name: row.name } });
});

router.post('/register', (req, res) => {
  const { name, pin } = req.body || {};
  if (!auth.validateName(name)) return res.status(400).json({ error: 'Name: 1-20 letters, numbers, spaces.' });
  if (!auth.validatePin(pin)) return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
  if (stmts.playerByName.get(name.trim())) return res.status(409).json({ error: 'That name is taken.' });
  const user = auth.createPlayer(name, pin);
  auth.issueSession(req, res, user.id);
  res.json({ user });
});

router.post('/logout', (req, res) => { auth.clearSession(req, res); res.json({ ok: true }); });

router.get('/me', (req, res) => {
  res.json({ user: req.user, defaults: DEFAULT_SETTINGS, historyDays: HISTORY_DAYS, idleHours: manager.IDLE_HOURS });
});

// ----- players -----
router.get('/players', requireUser, (req, res) => {
  res.json({ players: stmts.allPlayers.all() });
});

// ----- games -----
router.post('/games', requireUser, (req, res) => {
  const game = manager.create(req.user, (req.body && req.body.settings) || {});
  res.json({ id: game.id, code: game.code });
});

router.get('/games', requireUser, (req, res) => {
  const mine = manager.forPlayer(req.user.id).map(g => gameCard(g, req.user.id));
  const mineIds = new Set(mine.map(g => g.id));
  const open = manager.openLobbies().filter(g => !mineIds.has(g.id)).map(g => gameCard(g, req.user.id));
  res.json({ mine, open });
});

router.get('/games/code/:code', requireUser, (req, res) => {
  const g = manager.byCode(req.params.code);
  if (!g) return res.status(404).json({ error: 'No open game with that code.' });
  res.json({ id: g.id, code: g.code });
});

router.get('/games/:id', requireUser, (req, res) => {
  const g = manager.get(req.params.id);
  if (g) return res.json({ game: g.view() });
  const row = stmts.gameById.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Game not found.' });
  res.json({ game: JSON.parse(row.state) && { ...publicEnded(row) } });
});

function publicEnded(row) {
  const state = JSON.parse(row.state);
  return {
    id: row.id, code: row.code, status: row.status, phase: 'ended', hostName: state.hostName, settings: state.settings,
    roundNo: state.roundNo, players: state.players, summary: row.summary ? JSON.parse(row.summary) : state.summary,
    startedAt: row.started_at, endedAt: row.ended_at, endedByName: state.endedByName, log: state.log,
  };
}

// ----- history -----
router.get('/history', requireUser, (req, res) => {
  const since = Date.now() - HISTORY_DAYS * 24 * 3600 * 1000;
  const rows = stmts.endedGames.all(since).map(r => {
    const s = r.summary ? JSON.parse(r.summary) : null;
    return {
      id: r.id, code: r.code, startedAt: r.started_at, endedAt: r.ended_at,
      host: s ? s.host : null, endedBy: s ? s.endedBy : null, roundsPlayed: s ? s.roundsPlayed : 0,
      players: s ? s.players.map(p => ({ id: p.id, name: p.name, net: p.net })) : [],
      totalBuyIn: s ? s.totalBuyIn : 0,
    };
  });
  res.json({ games: rows, historyDays: HISTORY_DAYS });
});

router.get('/history/:id', requireUser, (req, res) => {
  const row = stmts.gameById.get(req.params.id);
  if (!row || row.status !== 'ended') return res.status(404).json({ error: 'Game not found.' });
  const rounds = stmts.roundsForGame.all(row.id).map(r => ({ ...JSON.parse(r.data), createdAt: r.created_at }));
  res.json({ game: publicEnded(row), rounds });
});

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof GameError) return res.status(400).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad JSON.' });
  console.error(err);
  res.status(500).json({ error: 'Server error.' });
});

module.exports = router;
