'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'blackjack.db');

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pin_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    host_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    ended_by TEXT,
    state TEXT NOT NULL,
    summary TEXT
  );
  CREATE INDEX IF NOT EXISTS games_status ON games(status, ended_at);

  CREATE TABLE IF NOT EXISTS rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    round_no INTEGER NOT NULL,
    dealer_id TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rounds_game ON rounds(game_id, round_no);
`);

const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);

const stmts = {
  playerByName: db.prepare('SELECT * FROM players WHERE name = ? COLLATE NOCASE'),
  playerById: db.prepare('SELECT id, name, created_at FROM players WHERE id = ?'),
  allPlayers: db.prepare('SELECT id, name FROM players ORDER BY name COLLATE NOCASE'),
  insertPlayer: db.prepare('INSERT INTO players (id, name, pin_hash, created_at) VALUES (?, ?, ?, ?)'),
  insertSession: db.prepare('INSERT INTO sessions (token, player_id, created_at) VALUES (?, ?, ?)'),
  sessionPlayer: db.prepare('SELECT p.id, p.name FROM sessions s JOIN players p ON p.id = s.player_id WHERE s.token = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),

  upsertGame: db.prepare(`INSERT INTO games (id, code, host_id, status, created_at, started_at, ended_at, ended_by, state, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, started_at=excluded.started_at, ended_at=excluded.ended_at,
      ended_by=excluded.ended_by, state=excluded.state, summary=excluded.summary`),
  liveGames: db.prepare("SELECT state FROM games WHERE status != 'ended'"),
  gameById: db.prepare('SELECT * FROM games WHERE id = ?'),
  endedGames: db.prepare("SELECT id, code, host_id, started_at, ended_at, ended_by, summary FROM games WHERE status = 'ended' AND ended_at >= ? ORDER BY ended_at DESC"),
  insertRound: db.prepare('INSERT INTO rounds (game_id, round_no, dealer_id, data, created_at) VALUES (?, ?, ?, ?, ?)'),
  roundsForGame: db.prepare('SELECT round_no, dealer_id, data, created_at FROM rounds WHERE game_id = ? ORDER BY round_no'),
  purgeEnded: db.prepare("DELETE FROM games WHERE status = 'ended' AND ended_at < ?"),
  purgeStaleLobbies: db.prepare("DELETE FROM games WHERE status = 'lobby' AND created_at < ?"),
  deleteGame: db.prepare('DELETE FROM games WHERE id = ?'),
};

function purge() {
  const now = Date.now();
  const ended = stmts.purgeEnded.run(now - HISTORY_DAYS * 24 * 3600 * 1000);
  const lobbies = stmts.purgeStaleLobbies.run(now - 2 * 24 * 3600 * 1000);
  return { endedRemoved: ended.changes, lobbiesRemoved: lobbies.changes };
}

module.exports = { db, stmts, purge, DB_PATH, HISTORY_DAYS };
