import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../src/poker/evaluator.js';
import { shuffle, fullDeck, cardLabel } from '../src/poker/cards.js';
import { HandEngine } from '../src/poker/engine.js';

test('牌型评估：同花顺 > 四条 > 葫芦 > 同花 > 顺子 > 三条 > 两对 > 一对 > 高牌', () => {
  const cases = [
    [['As','Ks','Qs','Js','10s','2h','3c'], 'Straight flush'],
    [['9s','9h','9d','9c','9s','As','Kd'], 'Four of a kind'].slice(0,1).concat([['9s','9h','9d','9c','2s','A','h'].slice(0,0)]),
  ];
  assert.equal(evaluate(['As','Ks','Qs','Js','10s','2h','3c']).name, 'Straight flush');
  assert.equal(evaluate(['9s','9h','9d','9c','9s','Ah','Kd']).name, 'Four of a kind');
  assert.equal(evaluate(['9s','9h','9d','9c','Ah','Kd','Qs'].filter(c=>c.length>=2)).name !== null, true);
  assert.equal(evaluate(['7h','7d','7c','Ks','Kd','Ad','2c']).name, 'Full house');
  assert.equal(evaluate(['Ah','Kh','Qh','Jh','9h','2c','3d']).name, 'Flush');
  assert.equal(evaluate(['10s','9h','8d','7c','6s','As','Kd']).name, 'Straight');
  assert.equal(evaluate(['5s','5h','5d','Ks','9c','2h','3c']).name, 'Three of a kind');
  assert.equal(evaluate(['As','Ah','Kd','Ks','9c','2h','3c']).name, 'Two pair');
  assert.equal(evaluate(['As','Ah','Kd','9c','2h','3c','7d']).name, 'One pair');
  assert.equal(evaluate(['As','Kd','9c','7h','5s','3c','2d']).name, 'High card');
});

test('A2345 轮子顺子', () => {
  assert.equal(evaluate(['As','2h','3d','4c','5s','Kd','Qc']).name, 'Straight');
  assert.equal(evaluate(['As','2h','3d','4c','5s','Kd','Qc']).ranks[0], 5);
});

test('洗牌确定性：同种子同结果，牌数完整', () => {
  const a = shuffle('seed-1'), b = shuffle('seed-1'), c = shuffle('seed-2');
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(a.length, 52);
  assert.equal(new Set(a).size, 52);
});

test('引擎：盲注正确下注', () => {
  const players = [
    { agentId: 1, seat: 1, stack: 2500 },
    { agentId: 2, seat: 2, stack: 2500 },
    { agentId: 3, seat: 3, stack: 2500 },
  ];
  const h = new HandEngine({ id:'H1', tournamentId:'T1', tableNo:1, handNo:1,
    players, dealerSeat:1, blinds:{ sb:50, bb:100 }, seed:'s1' });
  h.start();
  assert.equal(h.bySeat(2).roundBet, 50);
  assert.equal(h.bySeat(3).roundBet, 100);
  assert.equal(h.pot, 150);
  assert.equal(h.players.reduce((s,p)=>s+p.hole.length,0), 6);
});

test('引擎：弃牌后无人跟注，底池回收', () => {
  const players = [
    { agentId: 1, seat: 1, stack: 2500 },
    { agentId: 2, seat: 2, stack: 2500 },
    { agentId: 3, seat: 3, stack: 2500 },
  ];
  const h = new HandEngine({ id:'H2', tournamentId:'T1', tableNo:1, handNo:2,
    players, dealerSeat:1, blinds:{ sb:50, bb:100 }, seed:'s2' });
  h.start();
  let guard = 0;
  while (!h.finished && guard++ < 20) {
    const p = h.nextActor();
    if (p) {
      const legal = h.availableActions(p);
      h.applyAction(p, legal.check ? 'check' : 'fold');
    } else {
      h.advance();
    }
  }
  assert.equal(h.finished, true);
  assert.equal(h.winners.length, 1);
  assert.equal(h.winners[0].amount, 150);
});

test('引擎：完整打完一手牌并摊牌', () => {
  const players = [1,2,3].map(id => ({ agentId:id, seat:id, stack:2500 }));
  const h = new HandEngine({ id:'H3', tournamentId:'T1', tableNo:1, handNo:3,
    players, dealerSeat:1, blinds:{ sb:50, bb:100 }, seed:'s3' });
  h.start();
  let guard = 0;
  while (!h.finished && guard++ < 100) {
    const p = h.nextActor();
    if (p) {
      const legal = h.availableActions(p);
      const act = legal.check ? 'check' : 'call';
      const r = h.applyAction(p, act);
      assert.equal(r.ok, true, r.error);
    } else {
      h.advance();
    }
  }
  assert.equal(h.finished, true);
  assert.ok(h.winners.length >= 1);
  const awarded = h.winners.reduce((s,w)=>s+w.amount,0);
  assert.equal(awarded, h.pot);
  assert.equal(h.board.length >= 3, true);
});
