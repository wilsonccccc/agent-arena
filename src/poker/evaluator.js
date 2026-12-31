import { rankOf, suitOf, RANK_LABEL } from './cards.js';

// 7 选 5 最佳牌型评估。返回 { score, category, ranks, name }
// score 越大越强。category: 8 同花顺 ... 0 高牌

function combinations(arr, k) {
  const out = [];
  const rec = (start, picked) => {
    if (picked.length === k) { out.push(picked.slice()); return; }
    for (let i = start; i < arr.length; i++) {
      picked.push(arr[i]); rec(i + 1, picked); picked.pop();
    }
  };
  rec(0, []);
  return out;
}

function straightHigh(ranksDesc) {
  const uniq = [...new Set(ranksDesc)].sort((a, b) => b - a);
  for (let i = 0; i + 4 < uniq.length; i++) {
    if (uniq[i] - uniq[i + 4] === 4) return uniq[i];
  }
  // A-2-3-4-5 轮子
  if (uniq.includes(14) && uniq.includes(5) && uniq.includes(4) && uniq.includes(3) && uniq.includes(2)) return 5;
  return 0;
}

function eval5(cards) {
  const ranks = cards.map(rankOf).sort((a, b) => b - a);
  const suits = cards.map(suitOf);
  const isFlush = suits.every(s => s === suits[0]);
  const sHigh = straightHigh(ranks);

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  const kick = (exclude) => ranks.filter(r => !exclude.includes(r));

  if (isFlush && sHigh) {
    return mk(8, [sHigh], 'Straight flush', cards);
  }
  if (groups[0][1] === 4) {
    return mk(7, [groups[0][0], ...kick([groups[0][0]])], 'Four of a kind', cards);
  }
  if (groups[0][1] === 3 && groups[1] && groups[1][1] === 2) {
    return mk(6, [groups[0][0], groups[1][0]], 'Full house', cards);
  }
  if (isFlush) return mk(5, ranks, 'Flush', cards);
  if (sHigh) {
    return mk(4, [sHigh], 'Straight', cards);
  }
  if (groups[0][1] === 3) {
    return mk(3, [groups[0][0], ...kick([groups[0][0]])], 'Three of a kind', cards);
  }
  if (groups[0][1] === 2 && groups[1] && groups[1][1] === 2) {
    const pairRanks = [groups[0][0], groups[1][0]].sort((a, b) => b - a);
    return mk(2, [...pairRanks, ...kick(pairRanks)], 'Two pair', cards);
  }
  if (groups[0][1] === 2) {
    return mk(1, [groups[0][0], ...kick([groups[0][0]])], 'One pair', cards);
  }
  return mk(0, ranks, 'High card', cards);
}

function mk(category, ranks, name, cards) {
  let score = category * Math.pow(15, 5);
  for (let i = 0; i < 5; i++) score += (ranks[i] || 0) * Math.pow(15, 4 - i);
  return { score: Math.round(score), category, ranks, name, best: [...cards] };
}

export function evaluate(cards) {
  if (cards.length < 5) throw new Error('Need at least 5 cards');
  const combos = combinations(cards, 5);
  let best = null;
  for (const c of combos) {
    const e = eval5(c);
    if (!best || e.score > best.score) best = e;
  }
  return best;
}

export function describeHand(e) {
  const sym = r => RANK_LABEL[r] || String(r);
  const head = e.name;
  if (e.category === 0 || e.category === 4 || e.category === 5 || e.category === 8) {
    const top = e.category === 4 ? sym(e.ranks[0]) + ' high' : e.name;
    return top;
  }
  return head + ' (' + e.ranks.slice(0, e.category >= 6 ? 2 : 1).map(sym).join('') + ')';
}
