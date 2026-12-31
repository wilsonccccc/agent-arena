import { createHmac } from 'node:crypto';

export const SUITS = ['s', 'h', 'd', 'c'];
export const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
export const RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };

export function rankOf(card) {
  const r = card.slice(0, -1);
  return r === 'T' ? 10 : r === 'J' ? 11 : r === 'Q' ? 12 : r === 'K' ? 13 : r === 'A' ? 14 : Number(r);
}
export function suitOf(card) { return card.slice(-1); }
export function cardLabel(card) {
  const r = rankOf(card), s = suitOf(card);
  return (RANK_LABEL[r] || String(r)) + ({ s: '♠', h: '♥', d: '♦', c: '♣' }[s] || s);
}

export function fullDeck() {
  const d = [];
  for (const r of RANKS) {
    const label = RANK_LABEL[r] || String(r);
    for (const s of SUITS) d.push(label + s);
  }
  return d;
}

// 确定性 PRNG：HMAC(seed, counter) 产生字节流，保证同一 seed 洗出同一副牌
function makeRng(seed) {
  let counter = 0, pool = [];
  return function nextByte() {
    if (pool.length === 0) {
      const buf = createHmac('sha256', seed).update(String(counter++)).digest();
      pool = Array.from(buf);
    }
    return pool.shift();
  };
}

export function shuffle(seed) {
  const deck = fullDeck();
  const rng = makeRng(String(seed));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rng() % (i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function draw(deck, n) { return deck.splice(0, n); }
