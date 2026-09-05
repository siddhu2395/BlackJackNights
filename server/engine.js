'use strict';
// Pure blackjack rules: shoe, hand values, dealer policy, settlement.
const { randomInt } = require('crypto');

const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function buildShoe(decks) {
  const cards = [];
  for (let d = 0; d < decks; d++) {
    for (const s of SUITS) for (const r of RANKS) cards.push(r + s);
  }
  // Fisher-Yates with a CSPRNG
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

function rankOf(card) { return card.slice(0, -1); }

function cardPoints(card) {
  const r = rankOf(card);
  if (r === 'A') return 11;
  if (r === 'K' || r === 'Q' || r === 'J' || r === '10') return 10;
  return Number(r);
}

function handValue(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    const p = cardPoints(c);
    total += p;
    if (p === 11) aces++;
  }
  while (total > 21 && aces > 0) { total -= 10; aces--; }
  return { total, soft: aces > 0, bust: total > 21 };
}

// A natural: exactly two cards totalling 21 on an unsplit hand.
function isNatural(cards, fromSplit = false) {
  return !fromSplit && cards.length === 2 && handValue(cards).total === 21;
}

function canSplit(cards) {
  return cards.length === 2 && cardPoints(cards[0]) === cardPoints(cards[1]);
}

function dealerShouldHit(cards, hitsSoft17) {
  const v = handValue(cards);
  if (v.total < 17) return true;
  if (v.total === 17 && v.soft && hitsSoft17) return true;
  return false;
}

// Returns { outcome, payout } where payout is the total returned to the player
// (stake included). outcome in: blackjack | win | push | lose | bust
function settle(hand, dealerCards, blackjackPayout) {
  const bet = hand.bet;
  const pv = handValue(hand.cards);
  const dv = handValue(dealerCards);
  const playerNatural = isNatural(hand.cards, hand.fromSplit);
  const dealerNatural = isNatural(dealerCards);

  if (pv.bust) return { outcome: 'bust', payout: 0 };
  if (playerNatural && dealerNatural) return { outcome: 'push', payout: bet };
  if (playerNatural) return { outcome: 'blackjack', payout: round2(bet + bet * blackjackPayout) };
  if (dealerNatural) return { outcome: 'lose', payout: 0 };
  if (dv.bust) return { outcome: 'win', payout: bet * 2 };
  if (pv.total > dv.total) return { outcome: 'win', payout: bet * 2 };
  if (pv.total === dv.total) return { outcome: 'push', payout: bet };
  return { outcome: 'lose', payout: 0 };
}

function round2(n) { return Math.round(n * 100) / 100; }

module.exports = { SUITS, RANKS, buildShoe, rankOf, cardPoints, handValue, isNatural, canSplit, dealerShouldHit, settle, round2 };
