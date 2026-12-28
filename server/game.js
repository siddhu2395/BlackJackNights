'use strict';
// Game state machine. One instance per table. All mutations go through act().
const crypto = require('crypto');
const E = require('./engine');

const DEFAULT_SETTINGS = {
  decks: 6,
  minBuyIn: 5,          // hard floor per the house rules
  minBet: 1,
  maxBet: 0,            // 0 = no cap (other than balance)
  dealerRotateEvery: 8, // rounds
  blackjackPayout: 1.5, // 3:2
  dealerHitsSoft17: false,
  maxSplitHands: 4,
};

const MIN_BUY_IN_FLOOR = 5;
const LOG_LIMIT = 40;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

class GameError extends Error {}

function fail(msg) { throw new GameError(msg); }
function money(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return NaN;
  return Math.round(v * 100) / 100;
}
function genCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return s;
}

function sanitizeSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS };
  const num = (k, min, max, integer) => {
    if (input[k] === undefined || input[k] === null || input[k] === '') return;
    let v = Number(input[k]);
    if (!Number.isFinite(v)) return;
    if (integer) v = Math.round(v);
    s[k] = Math.min(max, Math.max(min, v));
  };
  num('decks', 1, 8, true);
  num('minBuyIn', MIN_BUY_IN_FLOOR, 10000, false);
  num('minBet', 0.5, 1000, false);
  num('maxBet', 0, 100000, false);
  num('dealerRotateEvery', 1, 100, true);
  num('maxSplitHands', 2, 4, true);
  if (input.blackjackPayout !== undefined) s.blackjackPayout = Number(input.blackjackPayout) === 1 ? 1 : 1.5;
  if (input.dealerHitsSoft17 !== undefined) s.dealerHitsSoft17 = !!input.dealerHitsSoft17;
  s.minBuyIn = money(s.minBuyIn);
  s.minBet = money(s.minBet);
  s.maxBet = money(s.maxBet);
  return s;
}

class Game {
  constructor(state) {
    Object.assign(this, state);
    if (!this.lastActivityAt) this.lastActivityAt = this.createdAt || Date.now();
    this.hooks = { onRound: null };
  }

  static create(host, settings) {
    return new Game({
      id: crypto.randomUUID(),
      code: genCode(),
      hostId: host.id,
      hostName: host.name,
      status: 'lobby',
      phase: 'lobby',
      settings: sanitizeSettings(settings),
      players: [],
      invited: [],
      dealerId: null,
      dealerRounds: 0,
      dealerHistory: [],
      roundNo: 0,
      shoe: [],
      round: null,
      log: [],
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      startedAt: null,
      endedAt: null,
      endedBy: null,
      endedByName: null,
      summary: null,
    });
  }

  static fromJSON(json) { return new Game(JSON.parse(json)); }

  toJSON() {
    const { hooks, ...rest } = this;
    return rest;
  }

  // ---------- helpers ----------
  player(id) { return this.players.find(p => p.id === id); }
  activePlayers() { return this.players.filter(p => p.active).sort((a, b) => a.seat - b.seat); }
  isMember(id) { const p = this.player(id); return !!(p && p.active); }
  isHost(id) { return this.hostId === id; }
  isDealer(id) { return this.dealerId === id; }
  canRunTable(id) { return this.isHost(id) || this.isDealer(id); }
  say(text) {
    this.log.push({ t: Date.now(), text });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }
  nameOf(id) { const p = this.player(id); return p ? p.name : '?'; }

  draw() {
    if (this.shoe.length === 0) {
      this.shoe = E.buildShoe(this.settings.decks);
      this.say('Shoe ran out mid-round. Fresh shoe shuffled.');
    }
    return this.shoe.pop();
  }

  currentHand() {
    if (!this.round || this.phase !== 'playing') return null;
    return this.round.hands[this.round.turn] || null;
  }

  // ---------- membership ----------
  join(user, buyIn) {
    if (this.status === 'ended') fail('This game has ended.');
    buyIn = money(buyIn);
    if (!Number.isFinite(buyIn) || buyIn < this.settings.minBuyIn) fail(`Minimum buy-in is $${this.settings.minBuyIn}.`);
    let p = this.player(user.id);
    if (p && p.active) fail('You are already at this table.');
    const seat = this.players.reduce((m, q) => Math.max(m, q.seat), 0) + 1;
    if (p) {
      p.active = true; p.leftAt = null; p.seat = seat;
      p.buyIn = money(p.buyIn + buyIn); p.balance = money(p.balance + buyIn);
      p.pendingLeave = false;
    } else {
      p = { id: user.id, name: user.name, seat, buyIn, balance: buyIn, active: true, joinedAt: Date.now(), leftAt: null, pendingLeave: false };
      this.players.push(p);
    }
    this.invited = this.invited.filter(i => i.id !== user.id);
    this.say(`${p.name} sat down with $${fmt(buyIn)}.`);
    if (this.status === 'active' && this.phase === 'waiting') this.startBetting();
  }

  rebuy(pid, amount) {
    const p = this.player(pid);
    if (!p || !p.active) fail('You are not at this table.');
    amount = money(amount);
    if (!Number.isFinite(amount) || amount < this.settings.minBuyIn) fail(`Minimum rebuy is $${this.settings.minBuyIn}.`);
    if (!['lobby', 'betting', 'result', 'waiting'].includes(this.phase)) fail('You can rebuy between rounds.');
    p.buyIn = money(p.buyIn + amount);
    p.balance = money(p.balance + amount);
    this.say(`${p.name} rebought for $${fmt(amount)}.`);
  }

  leave(pid, byHost = false) {
    const p = this.player(pid);
    if (!p || !p.active) fail('Player is not at this table.');
    if (this.phase === 'playing' || this.phase === 'dealer') {
      // Stand all their live hands; they get removed once the round settles.
      p.pendingLeave = true;
      for (const h of this.round.hands) if (h.playerId === pid && !h.done) h.done = true;
      this.say(`${p.name} will leave after this round.`);
      if (this.phase === 'playing') this.advanceTurn();
      return;
    }
    const dealerLeaving = this.phase === 'betting' && this.isDealer(pid);
    if (dealerLeaving) {
      this.refundBets();
      this.say('Dealer left before the deal. All bets were refunded.');
    } else if (this.phase === 'betting' && this.round.bets[pid] > 0) {
      p.balance = money(p.balance + this.round.bets[pid]);
      delete this.round.bets[pid];
    }
    this.removePlayer(p, byHost);
    if (this.status === 'active') {
      if (this.activePlayers().length < 2) {
        this.phase = 'waiting';
        this.round = null;
        this.say('Waiting for at least two players.');
      } else if (dealerLeaving) {
        this.round.dealerId = this.dealerId;
        this.round.startedAt = Date.now();
      }
    }
  }

  removePlayer(p, byHost) {
    p.active = false;
    p.leftAt = Date.now();
    p.pendingLeave = false;
    this.say(byHost ? `${p.name} was removed by the host.` : `${p.name} cashed out with $${fmt(p.balance)}.`);
    if (this.dealerId === p.id) {
      this.rotateDealer(p.seat);
    }
    if (this.hostId === p.id) {
      const next = this.activePlayers()[0];
      if (next) { this.hostId = next.id; this.hostName = next.name; this.say(`${next.name} is now the host.`); }
    }
  }

  invite(hostId, target) {
    if (!this.isHost(hostId)) fail('Only the host can add players.');
    if (this.status === 'ended') fail('Game has ended.');
    if (this.isMember(target.id)) fail(`${target.name} is already at the table.`);
    if (this.invited.some(i => i.id === target.id)) return;
    this.invited.push({ id: target.id, name: target.name });
    this.say(`${target.name} was invited by the host.`);
  }

  uninvite(hostId, targetId) {
    if (!this.isHost(hostId)) fail('Only the host can do that.');
    this.invited = this.invited.filter(i => i.id !== targetId);
  }

  updateSettings(hostId, settings) {
    if (!this.isHost(hostId)) fail('Only the host can change settings.');
    if (this.status !== 'lobby') fail('Settings are locked once the game starts.');
    this.settings = sanitizeSettings({ ...this.settings, ...settings });
    for (const p of this.players) {
      if (p.buyIn < this.settings.minBuyIn) fail(`${p.name} bought in below the new minimum. Lower the minimum or have them rebuy.`);
    }
    this.say('Host updated the table settings.');
  }

  // ---------- lifecycle ----------
  start(pid) {
    if (!this.isHost(pid)) fail('Only the host can start the game.');
    if (this.status !== 'lobby') fail('Game already started.');
    const active = this.activePlayers();
    if (active.length < 2) fail('Need at least two players (one deals, one plays).');
    this.status = 'active';
    this.startedAt = Date.now();
    this.dealerId = active[0].id;
    this.dealerRounds = 0;
    this.dealerHistory.push({ id: this.dealerId, name: this.nameOf(this.dealerId), fromRound: 1 });
    this.shoe = E.buildShoe(this.settings.decks);
    this.say(`Game on. ${this.nameOf(this.dealerId)} deals first.`);
    this.startBetting();
  }

  rotateDealer(fromSeat) {
    const active = this.activePlayers();
    if (active.length === 0) { this.dealerId = null; return; }
    const seat = fromSeat ?? (this.player(this.dealerId) || {}).seat ?? 0;
    const next = active.find(p => p.seat > seat) || active[0];
    this.dealerId = next.id;
    this.dealerRounds = 0;
    const fromRound = this.phase === 'betting' ? this.roundNo : this.roundNo + 1;
    const history = this.dealerHistory;
    if (history.at(-1)?.fromRound === fromRound) history.pop();
    history.push({ id: next.id, name: next.name, fromRound });
    this.say(`Dealer button passes to ${next.name}.`);
  }

  startBetting() {
    if (this.status !== 'active') return;
    if (this.dealerRounds >= this.settings.dealerRotateEvery) this.rotateDealer();
    if (this.activePlayers().length < 2) {
      this.phase = 'waiting'; this.round = null;
      this.say('Waiting for at least two players.');
      return;
    }
    if (this.shoe.length < this.settings.decks * 52 * 0.25) {
      this.shoe = E.buildShoe(this.settings.decks);
      this.say('Cut card reached. Shoe reshuffled.');
    }
    this.roundNo += 1;
    this.phase = 'betting';
    this.round = {
      no: this.roundNo,
      dealerId: this.dealerId,
      bets: {},
      hands: [],
      dealer: { cards: [], hidden: true },
      turn: -1,
      startedAt: Date.now(),
      settledAt: null,
      dealerNet: 0,
    };
  }

  refundBets() {
    for (const [id, bet] of Object.entries(this.round.bets)) {
      const player = this.player(id);
      if (player && bet > 0) player.balance = money(player.balance + bet);
    }
    this.round.bets = {};
  }

  bet(pid, amount) {
    if (this.phase !== 'betting') fail('Betting is closed.');
    const p = this.player(pid);
    if (!p || !p.active) fail('You are not at this table.');
    if (this.isDealer(pid)) fail('The dealer is the bank this round and does not bet.');
    amount = money(amount);
    if (!Number.isFinite(amount) || amount <= 0) fail('Enter a bet amount.');
    if (amount < this.settings.minBet) fail(`Minimum bet is $${fmt(this.settings.minBet)}.`);
    if (this.settings.maxBet > 0 && amount > this.settings.maxBet) fail(`Maximum bet is $${fmt(this.settings.maxBet)}.`);
    const prev = this.round.bets[pid] || 0;
    const available = money(p.balance + prev);
    if (amount > available) fail(`You only have $${fmt(available)}. Rebuy to bet more.`);
    p.balance = money(available - amount);
    this.round.bets[pid] = amount;
    this.say(`${p.name} bets $${fmt(amount)}.`);
  }

  sitOut(pid) {
    if (this.phase !== 'betting') fail('Betting is closed.');
    const p = this.player(pid);
    if (!p || !p.active) fail('You are not at this table.');
    if (this.isDealer(pid)) fail('The dealer cannot sit out.');
    const prev = this.round.bets[pid] || 0;
    if (prev > 0) p.balance = money(p.balance + prev);
    this.round.bets[pid] = 0;
    this.say(`${p.name} sits this one out.`);
  }

  deal(pid) {
    if (this.phase !== 'betting') fail('Not in the betting phase.');
    if (!this.canRunTable(pid)) fail('Only the dealer or host can deal.');
    const bettors = this.activePlayers().filter(p => !this.isDealer(p.id) && (this.round.bets[p.id] || 0) > 0);
    if (bettors.length === 0) fail('No bets on the table yet.');
    for (const p of this.activePlayers()) {
      if (!this.isDealer(p.id) && this.round.bets[p.id] === undefined) this.round.bets[p.id] = 0;
    }
    const r = this.round;
    r.hands = bettors.map(p => ({
      id: crypto.randomUUID().slice(0, 8), playerId: p.id, cards: [], bet: r.bets[p.id],
      doubled: false, fromSplit: false, done: false, outcome: null, payout: 0,
    }));
    // Deal like a real table: one card each, dealer, second card each, dealer hole.
    for (const h of r.hands) h.cards.push(this.draw());
    r.dealer.cards.push(this.draw());
    for (const h of r.hands) h.cards.push(this.draw());
    r.dealer.cards.push(this.draw());
    r.dealer.hidden = true;
    this.phase = 'playing';
    this.say(`Round ${r.no}: cards are out. Dealer shows ${pretty(r.dealer.cards[0])}.`);

    // Dealer peeks for blackjack when showing an Ace or a ten.
    if (E.isNatural(r.dealer.cards)) {
      this.say('Dealer has blackjack!');
      for (const h of r.hands) h.done = true;
      this.dealerPlay();
      return;
    }
    for (const h of r.hands) {
      if (E.isNatural(h.cards)) { h.done = true; this.say(`${this.nameOf(h.playerId)} has blackjack!`); }
    }
    r.turn = -1;
    this.advanceTurn();
  }

  advanceTurn() {
    const r = this.round;
    let i = Math.max(0, r.turn);
    while (i < r.hands.length && r.hands[i].done) i++;
    if (i >= r.hands.length) { this.dealerPlay(); return; }
    r.turn = i;
  }

  requireTurn(pid) {
    if (this.phase !== 'playing') fail('Not your turn.');
    const h = this.currentHand();
    if (!h || h.playerId !== pid) fail('Not your turn.');
    return h;
  }

  hit(pid) {
    const h = this.requireTurn(pid);
    if (h.fromSplit && E.rankOf(h.cards[0]) === 'A' && h.cards.length >= 2) fail('Split aces take one card only.');
    h.cards.push(this.draw());
    const v = E.handValue(h.cards);
    if (v.bust) { h.done = true; h.outcome = 'bust'; this.say(`${this.nameOf(pid)} busts with ${v.total}.`); }
    else if (v.total === 21) { h.done = true; }
    this.advanceTurn();
  }

  stand(pid) {
    const h = this.requireTurn(pid);
    h.done = true;
    this.say(`${this.nameOf(pid)} stands on ${E.handValue(h.cards).total}.`);
    this.advanceTurn();
  }

  double(pid) {
    const h = this.requireTurn(pid);
    if (h.cards.length !== 2) fail('You can only double on your first two cards.');
    if (h.fromSplit && E.rankOf(h.cards[0]) === 'A') fail('Cannot double split aces.');
    const p = this.player(pid);
    if (p.balance < h.bet) fail(`Doubling needs $${fmt(h.bet)} more. You have $${fmt(p.balance)}.`);
    p.balance = money(p.balance - h.bet);
    h.bet = money(h.bet * 2);
    h.doubled = true;
    h.cards.push(this.draw());
    h.done = true;
    const v = E.handValue(h.cards);
    if (v.bust) { h.outcome = 'bust'; this.say(`${p.name} doubles to $${fmt(h.bet)} and busts.`); }
    else this.say(`${p.name} doubles to $${fmt(h.bet)}, gets ${v.total}.`);
    this.advanceTurn();
  }

  split(pid) {
    const h = this.requireTurn(pid);
    if (!E.canSplit(h.cards)) fail('You can only split two cards of equal value.');
    const p = this.player(pid);
    const mine = this.round.hands.filter(x => x.playerId === pid).length;
    if (mine >= this.settings.maxSplitHands) fail(`Maximum ${this.settings.maxSplitHands} hands.`);
    if (h.fromSplit && E.rankOf(h.cards[0]) === 'A') fail('Cannot resplit aces.');
    if (p.balance < h.bet) fail(`Splitting needs $${fmt(h.bet)} more. You have $${fmt(p.balance)}.`);
    p.balance = money(p.balance - h.bet);
    const second = {
      id: crypto.randomUUID().slice(0, 8), playerId: pid, cards: [h.cards.pop()], bet: h.bet,
      doubled: false, fromSplit: true, done: false, outcome: null, payout: 0,
    };
    h.fromSplit = true;
    h.cards.push(this.draw());
    second.cards.push(this.draw());
    this.round.hands.splice(this.round.turn + 1, 0, second);
    const aces = E.rankOf(h.cards[0]) === 'A';
    for (const x of [h, second]) {
      const v = E.handValue(x.cards);
      if (aces || v.total === 21) x.done = true;
    }
    this.say(`${p.name} splits.`);
    this.advanceTurn();
  }

  dealerPlay() {
    const r = this.round;
    r.dealer.hidden = false;
    const needsPlay = r.hands.some(h => !E.handValue(h.cards).bust && !E.isNatural(h.cards, h.fromSplit)) && !E.isNatural(r.dealer.cards);
    if (needsPlay) {
      while (E.dealerShouldHit(r.dealer.cards, this.settings.dealerHitsSoft17)) r.dealer.cards.push(this.draw());
    }
    const dv = E.handValue(r.dealer.cards);
    this.say(dv.bust ? `Dealer busts with ${dv.total}.` : `Dealer ${E.isNatural(r.dealer.cards) ? 'has blackjack' : 'stands on ' + dv.total}.`);
    this.resolve();
  }

  resolve() {
    const r = this.round;
    const dealer = this.player(r.dealerId);
    let dealerNet = 0;
    const parts = [];
    const perPlayer = {};
    for (const h of r.hands) {
      const s = E.settle(h, r.dealer.cards, this.settings.blackjackPayout);
      h.outcome = s.outcome;
      h.payout = s.payout;
      const p = this.player(h.playerId);
      p.balance = money(p.balance + s.payout);
      dealerNet = money(dealerNet + h.bet - s.payout);
      perPlayer[h.playerId] = money((perPlayer[h.playerId] || 0) + s.payout - h.bet);
    }
    if (dealer) dealer.balance = money(dealer.balance + dealerNet);
    r.dealerNet = dealerNet;
    r.settledAt = Date.now();
    for (const [pid, net] of Object.entries(perPlayer)) parts.push(`${this.nameOf(pid)} ${signed(net)}`);
    parts.push(`${this.nameOf(r.dealerId)} (dealer) ${signed(dealerNet)}`);
    this.say(`Round ${r.no} settled: ${parts.join(', ')}.`);
    this.phase = 'result';
    this.dealerRounds += 1;

    if (this.hooks.onRound) {
      this.hooks.onRound(this, {
        no: r.no, dealerId: r.dealerId, dealerName: this.nameOf(r.dealerId), dealerCards: r.dealer.cards, dealerNet,
        hands: r.hands.map(h => ({ playerId: h.playerId, name: this.nameOf(h.playerId), cards: h.cards, bet: h.bet, outcome: h.outcome, payout: h.payout, net: money(h.payout - h.bet) })),
        sitOuts: Object.entries(r.bets).filter(([, b]) => b === 0).map(([pid]) => pid),
      });
    }
    for (const p of this.players.filter(x => x.active && x.pendingLeave)) this.removePlayer(p, false);
    if (r.endRequestedBy) return this.end(r.endRequestedBy);
    if (this.activePlayers().length < 2) { this.phase = 'waiting'; this.round = null; this.say('Waiting for at least two players.'); }
  }

  nextRound(pid) {
    if (this.phase !== 'result') fail('The round is still in progress.');
    if (!this.canRunTable(pid)) fail('Only the dealer or host can start the next round.');
    this.startBetting();
  }

  end(pid) {
    if (this.status === 'ended') fail('Game already ended.');
    const p = this.player(pid);
    if (!p) fail('Only players in this game can end it.');
    if (this.phase === 'playing') {
      if (!this.round.endRequestedBy) {
        this.round.endRequestedBy = pid;
        this.say(`${p.name} requested an end after this round.`);
      }
      return;
    }
    if (this.phase === 'betting') this.refundBets();
    this.status = 'ended';
    this.phase = 'ended';
    this.endedAt = Date.now();
    this.endedBy = pid;
    this.endedByName = p.name;
    this.round = null;
    this.summary = this.buildSummary();
    this.say(`${p.name} ended the game.`);
  }

  // Host can close a lobby any time; anyone can close a lobby nobody has bought into.
  close(pid) {
    if (this.status !== 'lobby') fail('Only a table that has not started can be closed. Use End game instead.');
    if (!this.isHost(pid) && this.activePlayers().length > 0) fail('Only the host can close this table.');
    this.status = 'closed';
    this.phase = 'closed';
    this.closedBy = pid;
  }

  isIdle(now, idleMs) { return this.status !== 'ended' && now - this.lastActivityAt >= idleMs; }

  // Called by the idle sweeper. Lobbies vanish; running games end with a normal summary.
  autoClose(reason) {
    if (this.status === 'lobby') { this.status = 'closed'; this.phase = 'closed'; this.closedBy = 'system'; return; }
    if (this.status !== 'active') return;
    if (this.phase === 'betting') this.refundBets();
    if (this.phase === 'playing') {
      // An idle table cannot wait for the remaining players to act.
      for (const hand of this.round.hands) hand.done = true;
      this.dealerPlay();
      if (this.status === 'ended') return;
    }
    this.status = 'ended'; this.phase = 'ended';
    this.endedAt = Date.now(); this.endedBy = 'system'; this.endedByName = reason;
    this.round = null;
    this.summary = this.buildSummary();
    this.say(`Table auto-closed: ${reason}.`);
  }

  buildSummary() {
    const players = this.players.map(p => ({
      id: p.id, name: p.name, buyIn: p.buyIn, finalBalance: p.balance, net: money(p.balance - p.buyIn), seat: p.seat, left: !p.active,
    })).sort((a, b) => b.net - a.net);
    return {
      players,
      settlement: settleUp(players),
      roundsPlayed: this.roundNo,
      dealers: this.dealerHistory,
      totalBuyIn: money(players.reduce((s, p) => s + p.buyIn, 0)),
      startedAt: this.startedAt, endedAt: this.endedAt, endedBy: this.endedByName, host: this.hostName,
    };
  }

  // ---------- public view ----------
  view(connected = new Set()) {
    const r = this.round;
    return {
      id: this.id, code: this.code, hostId: this.hostId, hostName: this.hostName, status: this.status, phase: this.phase,
      settings: this.settings, roundNo: this.roundNo, dealerId: this.dealerId, dealerRounds: this.dealerRounds,
      players: this.players.map(p => ({
        id: p.id, name: p.name, seat: p.seat, buyIn: p.buyIn, balance: p.balance, active: p.active,
        isDealer: p.id === this.dealerId, isHost: p.id === this.hostId, connected: connected.has(p.id), pendingLeave: !!p.pendingLeave,
      })),
      invited: this.invited,
      round: r ? {
        no: r.no, dealerId: r.dealerId, bets: r.bets, turn: r.turn, endRequestedBy: r.endRequestedBy || null,
        hands: r.hands.map(h => ({ ...h, value: E.handValue(h.cards), natural: E.isNatural(h.cards, h.fromSplit), canSplit: E.canSplit(h.cards) })),
        dealer: dealerView(r.dealer),
        dealerNet: r.dealerNet,
      } : null,
      shoeRemaining: this.shoe.length, log: this.log, createdAt: this.createdAt, lastActivityAt: this.lastActivityAt, startedAt: this.startedAt,
      endedAt: this.endedAt, endedBy: this.endedBy, endedByName: this.endedByName, summary: this.summary,
    };
  }

  // ---------- dispatcher ----------
  act(user, msg) {
    const t = msg.type;
    this.lastActivityAt = Date.now();
    switch (t) {
      case 'close': return this.close(user.id);
      case 'join': return this.join(user, msg.buyIn);
      case 'rebuy': return this.rebuy(user.id, msg.amount);
      case 'leave': return this.leave(user.id, false);
      case 'kick': if (!this.isHost(user.id)) fail('Only the host can remove players.'); return this.leave(msg.playerId, true);
      case 'invite': return this.invite(user.id, msg.player);
      case 'uninvite': return this.uninvite(user.id, msg.playerId);
      case 'settings': return this.updateSettings(user.id, msg.settings || {});
      case 'start': return this.start(user.id);
      case 'bet': return this.bet(user.id, msg.amount);
      case 'sitOut': return this.sitOut(user.id);
      case 'deal': return this.deal(user.id);
      case 'hit': return this.hit(user.id);
      case 'stand': return this.stand(user.id);
      case 'double': return this.double(user.id);
      case 'split': return this.split(user.id);
      case 'nextRound': return this.nextRound(user.id);
      case 'end': return this.end(user.id);
      default: fail(`Unknown action: ${t}`);
    }
  }
}

function dealerView(d) {
  if (!d.cards.length) return { cards: [], hidden: true, value: { total: 0, soft: false, bust: false } };
  const shown = d.hidden ? [d.cards[0], null] : d.cards;
  return { cards: shown, hidden: d.hidden, value: E.handValue(d.hidden ? [d.cards[0]] : d.cards) };
}

// Greedy debt settlement: fewest transfers so losers pay winners directly.
function settleUp(players) {
  const balances = players.map(p => ({ name: p.name, cents: Math.round(p.net * 100) }));
  const debtors = balances.filter(p => p.cents < 0).sort((a, b) => a.cents - b.cents);
  const creditors = balances.filter(p => p.cents > 0).sort((a, b) => b.cents - a.cents);
  const transfers = [];

  function pay(from, to) {
    const cents = Math.min(-from.cents, to.cents);
    transfers.push({ from: from.name, to: to.name, amount: cents / 100 });
    from.cents += cents;
    to.cents -= cents;
  }

  // An exact match can always form its own pair in an optimal settlement.
  for (const debtor of debtors) {
    const match = creditors.find(c => c.cents === -debtor.cents);
    if (match) pay(debtor, match);
  }

  const remaining = [...debtors, ...creditors].filter(p => p.cents);
  for (const group of settlementGroups(remaining)) {
    group.sort((a, b) => a.cents - b.cents);
    const owes = group.filter(p => p.cents < 0);
    const receives = group.filter(p => p.cents > 0).reverse();
    let next = 0;
    for (const debtor of owes) {
      while (debtor.cents && next < receives.length) {
        pay(debtor, receives[next]);
        if (!receives[next].cents) next++;
      }
    }
  }
  return transfers;
}

// A group of n players with zero total needs at most n - 1 transfers.
// Maximizing the number of independent groups minimizes the transfer count.
function settlementGroups(players) {
  if (players.length > 20) return [players]; // Bound the exponential work.
  const size = 1 << players.length;
  const totals = new Float64Array(size);
  const counts = new Uint8Array(size);
  const previous = new Uint32Array(size);

  // A mask identifies a subset. Try each player as the last one added
  // and count how often the running balance returns to zero.
  for (let mask = 1; mask < size; mask++) {
    const bit = mask & -mask;
    totals[mask] = totals[mask ^ bit] + players[31 - Math.clz32(bit)].cents;
    for (let bits = mask; bits; bits &= bits - 1) {
      const rest = mask ^ (bits & -bits);
      if (counts[rest] >= counts[mask]) {
        counts[mask] = counts[rest];
        previous[mask] = rest;
      }
    }
    if (totals[mask] === 0) counts[mask]++;
  }

  const groups = [];
  let group = [];
  for (let mask = size - 1; mask; mask = previous[mask]) {
    const rest = previous[mask];
    group.push(players[31 - Math.clz32(mask ^ rest)]);
    if (totals[rest] === 0) {
      groups.push(group);
      group = [];
    }
  }
  return groups;
}

function fmt(n) { return Number.isInteger(n) ? String(n) : n.toFixed(2); }
function signed(n) { return (n >= 0 ? '+$' : '-$') + fmt(Math.abs(n)); }
function pretty(card) {
  const r = E.rankOf(card); const s = card.slice(-1);
  return r + ({ S: '♠', H: '♥', D: '♦', C: '♣' }[s] || s);
}

module.exports = { Game, GameError, DEFAULT_SETTINGS, sanitizeSettings, settleUp, money };
