'use strict';
const crypto = require('crypto');
const { stmts } = require('./db');

const COOKIE = 'bj_session';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.'-]{0,19}$/;
const PIN_RE = /^\d{4}$/;

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPin(pin, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(pin, salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function playerFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  return stmts.sessionPlayer.get(token) || null;
}

function middleware(req, res, next) {
  req.user = playerFromRequest(req);
  next();
}

function issueSession(req, res, playerId) {
  const token = crypto.randomBytes(32).toString('hex');
  stmts.insertSession.run(token, playerId, Date.now());
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 24 * 3600}${secure ? '; Secure' : ''}`);
}

function clearSession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) stmts.deleteSession.run(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function validateName(name) {
  return typeof name === 'string' && NAME_RE.test(name.trim());
}
function validatePin(pin) {
  return typeof pin === 'string' && PIN_RE.test(pin);
}

function createPlayer(name, pin) {
  const id = crypto.randomUUID();
  stmts.insertPlayer.run(id, name.trim(), hashPin(pin), Date.now());
  return { id, name: name.trim() };
}

module.exports = { middleware, playerFromRequest, issueSession, clearSession, validateName, validatePin, verifyPin, createPlayer, parseCookies };
