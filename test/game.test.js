'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../server/engine');
const { Game, settleUp } = require('../server/game');

const A = { id: 'a', name: 'Sid' }, B = { id: 'b', name: 'Ravi' }, C = { id: 'c', name: 'Maya' };

test('hand values', () => {
  assert.equal(E.handValue(['AS', 'KD']).total, 21);
  assert.equal(E.handValue(['AS', 'AD', '9C']).total, 21);
  assert.equal(E.handValue(['AS', '6D']).soft, true);
  assert.equal(E.handValue(['KS', '6D', '9C']).bust, true);
  assert.ok(E.isNatural(['AS', 'QD']));
  assert.ok(!E.isNatural(['AS', 'QD'], true));
  assert.ok(E.canSplit(['KS', '10D']));
  assert.ok(!E.dealerShouldHit(['AS', '6D'], false));
  assert.ok(E.dealerShouldHit(['AS', '6D'], true));
});

test('settlement math', () => {
  assert.deepEqual(E.settle({ cards: ['AS', 'KD'], bet: 10, fromSplit: false }, ['9S', '8D'], 1.5), { outcome: 'blackjack', payout: 25 });
  assert.deepEqual(E.settle({ cards: ['9S', '9D'], bet: 10 }, ['9S', '8D'], 1.5), { outcome: 'win', payout: 20 });
  assert.deepEqual(E.settle({ cards: ['9S', '8D'], bet: 10 }, ['9S', '8D'], 1.5), { outcome: 'push', payout: 10 });
  assert.deepEqual(E.settle({ cards: ['9S', '7D'], bet: 10 }, ['9S', '8D'], 1.5), { outcome: 'lose', payout: 0 });
  assert.deepEqual(E.settle({ cards: ['9S', '7D', '9C'], bet: 10 }, ['9S', '8D', '9C'], 1.5), { outcome: 'bust', payout: 0 });
  assert.deepEqual(E.settle({ cards: ['9S', '7D'], bet: 10 }, ['9S', '8D', '9C'], 1.5), { outcome: 'win', payout: 20 });
});

// Cards listed in the order they will be dealt (shoe pops from the end).
function rig(g, cards) { g.shoe = [...cards].reverse(); }

function setup() {
  const g = Game.create(A, {});
  g.act(A, { type: 'join', buyIn: 50 });
  g.act(B, { type: 'join', buyIn: 20 });
  g.act(C, { type: 'join', buyIn: 20 });
  g.act(A, { type: 'start' });
  return g;
}

test('buy-in floor and lobby rules', () => {
  const g = Game.create(A, { minBuyIn: 1 });
  assert.equal(g.settings.minBuyIn, 5, 'minimum buy-in cannot go below $5');
  assert.throws(() => g.act(A, { type: 'join', buyIn: 4 }), /Minimum buy-in/);
  g.act(A, { type: 'join', buyIn: 5 });
  assert.throws(() => g.act(A, { type: 'start' }), /at least two/);
  assert.throws(() => g.act(B, { type: 'start' }), /Only the host/);
});

test('full round: bets, deal with a rigged shoe, resolution is zero-sum', () => {
  const g = setup();
  assert.equal(g.phase, 'betting');
  assert.equal(g.dealerId, 'a');
  assert.throws(() => g.act(A, { type: 'bet', amount: 5 }), /dealer/);
  assert.throws(() => g.act(B, { type: 'bet', amount: 25 }), /only have/);
  g.act(B, { type: 'bet', amount: 10 });
  g.act(C, { type: 'bet', amount: 5 });
  assert.equal(g.player('b').balance, 10);
  // rig() lists cards in dealing order. Deal order: B, C, dealer, B, C, dealer-hole.
  // B: 10 + 9 = 19, C: 5 + 6 = 11, dealer: 9 + 8 = 17, then 7H for C's double.
  rig(g, ['10H', '5C', '9C', '9D', '6C', '8H', '7H', '3S', '2S']);
  g.act(A, { type: 'deal' });
  assert.equal(g.phase, 'playing');
  assert.equal(g.currentHand().playerId, 'b');
  assert.throws(() => g.act(C, { type: 'hit' }), /Not your turn/);
  g.act(B, { type: 'stand' });
  assert.equal(g.currentHand().playerId, 'c');
  g.act(C, { type: 'double' }); // 11 + 7 = 18, bet becomes 10
  assert.equal(g.phase, 'result');
  const b = g.player('b'), c = g.player('c'), a = g.player('a');
  assert.equal(b.balance, 30);   // 20 + 10 win
  assert.equal(c.balance, 30);   // 20 - 10 + 20
  assert.equal(a.balance, 30);   // dealer paid 20
  assert.equal(a.balance + b.balance + c.balance, 90);
  assert.equal(g.dealerRounds, 1);
});

test('dealer rotates every 8 rounds and on dealer leaving', () => {
  const g = setup();
  for (let i = 0; i < 8; i++) {
    g.act(B, { type: 'bet', amount: 1 });
    g.act(C, { type: 'sitOut' });
    g.act(A, { type: 'deal' });
    if (g.phase === 'playing') g.act(B, { type: 'stand' });
    assert.equal(g.phase, 'result');
    assert.equal(g.dealerId, 'a');
    g.act(A, { type: 'nextRound' });
  }
  assert.equal(g.roundNo, 9);
  assert.equal(g.dealerId, 'b', 'button moves to the next seat after 8 rounds');
  assert.equal(g.dealerRounds, 0);
  g.act(B, { type: 'leave' });
  assert.equal(g.dealerId, 'c');
  assert.equal(g.phase, 'betting');
  g.act(C, { type: 'leave' });
  assert.equal(g.phase, 'waiting');
  g.act(B, { type: 'join', buyIn: 10 });
  assert.equal(g.phase, 'betting');
});

test('split creates two hands and charges a second bet', () => {
  const g = setup();
  g.act(B, { type: 'bet', amount: 5 });
  g.act(C, { type: 'sitOut' });
  // deal order: B, dealer, B, dealer-hole; then split draws: B1, B2; then dealer hits
  rig(g, ['8S', '9H', '8D', '7C', '3S', '2S', '10S', '10D']);
  g.act(A, { type: 'deal' });
  assert.ok(E.canSplit(g.currentHand().cards));
  g.act(B, { type: 'split' });
  assert.equal(g.round.hands.length, 2);
  assert.equal(g.player('b').balance, 10);
  assert.deepEqual(g.round.hands[0].cards, ['8S', '3S']);
  assert.deepEqual(g.round.hands[1].cards, ['8D', '2S']);
  g.act(B, { type: 'stand' });
  g.act(B, { type: 'stand' });
  assert.equal(g.phase, 'result');
});

test('anyone at the table can end; summary nets to zero and settles up', () => {
  const g = setup();
  g.act(B, { type: 'bet', amount: 10 });
  g.act(C, { type: 'bet', amount: 10 });
  rig(g, ['10H', '5C', '9C', '9D', '6C', '8H', '7H', '3S', '2S']);
  g.act(A, { type: 'deal' });
  g.act(B, { type: 'stand' });
  g.act(C, { type: 'stand' }); // C has 11, loses to 17
  assert.throws(() => g.act({ id: 'zz', name: 'Stranger' }, { type: 'end' }), /Only players/);
  g.act(C, { type: 'end' });
  assert.equal(g.status, 'ended');
  const s = g.summary;
  assert.equal(s.players.reduce((t, p) => t + p.net, 0), 0);
  assert.equal(s.endedBy, 'Maya');
  const byName = Object.fromEntries(s.players.map(p => [p.name, p.net]));
  assert.deepEqual(byName, { Sid: 0, Ravi: 10, Maya: -10 });
  assert.deepEqual(s.settlement, [{ from: 'Maya', to: 'Ravi', amount: 10 }]);
});

test('dealer departure refunds the last player before waiting', () => {
  const g = setup();
  g.act(C, { type: 'leave' });
  g.act(B, { type: 'bet', amount: 5 });
  g.act(A, { type: 'leave' });
  assert.equal(g.phase, 'waiting');
  assert.equal(g.player(B.id).balance, 20);
  g.act(B, { type: 'end' });
  assert.ok(g.summary.players.every(p => p.net === 0));
});

test('dealer departure resets betting and the replacement dealer settles the round', () => {
  const g = setup();
  for (const player of [B, C]) g.act(player, { type: 'bet', amount: 5 });
  g.act(A, { type: 'leave' });
  assert.equal(g.dealerId, B.id);
  assert.equal(g.round.dealerId, B.id);
  assert.deepEqual(g.round.bets, {});
  assert.equal(g.player(B.id).balance, 20);
  assert.equal(g.player(C.id).balance, 20);
  g.act(C, { type: 'bet', amount: 5 });
  rig(g, ['5C', '9C', '6C', '8H']);
  g.act(B, { type: 'deal' });
  g.act(C, { type: 'stand' });
  assert.deepEqual(g.players.map(p => p.balance), [50, 25, 15]);
});

function gameWithBust() {
  const g = setup();
  for (const player of [B, C]) g.act(player, { type: 'bet', amount: 5 });
  rig(g, ['10H', '5C', '9C', '9D', '6C', '8H', '7H']);
  g.act(A, { type: 'deal' });
  g.act(B, { type: 'hit' });
  return g;
}

test('end request survives restart and settles a bust and the remaining hand', () => {
  const g = gameWithBust();
  g.act(B, { type: 'end' });
  assert.equal(g.phase, 'playing');
  assert.equal(g.view().round.endRequestedBy, B.id);
  const restored = Game.fromJSON(JSON.stringify(g));
  restored.act(C, { type: 'stand' });
  assert.equal(restored.status, 'ended');
  assert.equal(restored.summary.endedBy, B.name);
  assert.deepEqual(restored.players.map(p => p.balance), [60, 15, 15]);
});

test('idle closure stands live hands and settles the bust', () => {
  const g = gameWithBust();
  g.autoClose('idle');
  assert.equal(g.status, 'ended');
  assert.deepEqual(g.players.map(p => p.balance), [60, 15, 15]);
});

test('settlement finds the shortest plan even when the largest balances do not match', () => {
  const players = [-8, -7, -5, 12, 8].map((net, i) => ({ name: String(i), net }));
  assert.deepEqual(settleUp(players), [
    { from: '0', to: '4', amount: 8 },
    { from: '1', to: '3', amount: 7 },
    { from: '2', to: '3', amount: 5 },
  ]);
  const cents = [-9, -8, -6, -4, 15, 12].map((net, i) => ({ name: String(i), net: net / 100 }));
  assertSettlement(cents, 4);
});

test('ten players settle in eight transfers across two independent groups', () => {
  const nets = [-12, -72, -15, -32, -68, -7, -60, -61, 131, 196];
  assertSettlement(nets.map((net, i) => ({ name: String(i), net })), 8);
});

function assertSettlement(players, count) {
  const payments = settleUp(players);
  assert.equal(payments.length, count);
  for (const player of players) {
    const received = payments.filter(p => p.to === player.name).reduce((sum, p) => sum + p.amount, 0);
    const paid = payments.filter(p => p.from === player.name).reduce((sum, p) => sum + p.amount, 0);
    assert.equal(Math.round((received - paid) * 100), Math.round(player.net * 100));
  }
}

test('settleUp minimises transfers', () => {
  const out = settleUp([{ name: 'a', net: 30 }, { name: 'b', net: -20 }, { name: 'c', net: -10 }]);
  assert.deepEqual(out, [{ from: 'b', to: 'a', amount: 20 }, { from: 'c', to: 'a', amount: 10 }]);
});

test('view is safe in every phase', () => {
  const g = setup();
  assert.equal(g.view().round.dealer.cards.length, 0);
  g.act(B, { type: 'bet', amount: 5 });
  g.act(C, { type: 'sitOut' });
  rig(g, ['10H', '9C', '6D', '8H']);
  g.act(A, { type: 'deal' });
  const v = g.view();
  assert.equal(v.round.dealer.cards[1], null, 'hole card hidden');
  assert.equal(v.shoeRemaining, g.shoe.length);
  g.act(A, { type: 'end' });
  assert.equal(g.view().round.endRequestedBy, A.id);
  assert.equal(g.view().summary, null);
  g.act(B, { type: 'stand' });
  assert.ok(g.view().summary);
});

test('lobby can be closed by host, or by anyone when empty', () => {
  const g = Game.create(A, {});
  g.act(A, { type: 'close' }); // host closes an empty lobby
  assert.equal(g.status, 'closed');
  const g2 = Game.create(A, {});
  g2.act(A, { type: 'join', buyIn: 10 });
  assert.throws(() => g2.act(B, { type: 'close' }), /Only the host/);
  g2.act(A, { type: 'close' });
  assert.equal(g2.status, 'closed');
  const g3 = Game.create(A, {});
  g3.act(B, { type: 'close' }); // nobody bought in, anyone can tidy it away
  assert.equal(g3.status, 'closed');
  const g4 = setup();
  assert.throws(() => g4.act(A, { type: 'close' }), /Use End game/);
});

test('idle tables auto-close: lobbies vanish, running games end with a summary', () => {
  const SIX_H = 6 * 3600 * 1000;
  const lobby = Game.create(A, {});
  assert.ok(!lobby.isIdle(lobby.lastActivityAt + SIX_H - 1, SIX_H));
  assert.ok(lobby.isIdle(lobby.lastActivityAt + SIX_H, SIX_H));
  lobby.autoClose('idle for 6 hours');
  assert.equal(lobby.status, 'closed');

  const g = setup();
  g.act(B, { type: 'bet', amount: 10 });
  const before = g.lastActivityAt;
  g.act(C, { type: 'sitOut' });
  assert.ok(g.lastActivityAt >= before, 'actions refresh activity');
  g.autoClose('idle for 6 hours');
  assert.equal(g.status, 'ended');
  assert.equal(g.summary.endedBy, 'idle for 6 hours');
  assert.equal(g.summary.players.reduce((t, p) => t + p.finalBalance, 0), 90, 'live bet refunded');
});
