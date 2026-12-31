import { shuffle, draw, cardLabel } from './cards.js';
import { evaluate } from './evaluator.js';

export const PHASES = ['preflop', 'flop', 'turn', 'river', 'showdown', 'done'];

export class HandEngine {
  constructor({ id, tournamentId, tableNo, handNo, players, dealerSeat, blinds, seed }) {
    this.id = id;
    this.tournamentId = tournamentId;
    this.tableNo = tableNo;
    this.handNo = handNo;
    this.dealerSeat = dealerSeat;
    this.sbSeat = null;   // 小盲座位，start() 时确定
    this.bbSeat = null;   // 大盲座位，start() 时确定
    this.blinds = { sb: blinds.sb, bb: blinds.bb };
    this.seed = String(seed);

    this.players = players.map(p => ({
      agentId: p.agentId,
      seat: p.seat,
      stack: p.stack,
      startStack: p.stack,
      hole: [],
      folded: false,
      allIn: false,
      roundBet: 0,
      contribution: 0
    }));

    this.deck = shuffle(this.seed + '|' + this.id);
    this.board = [];
    this.phase = 'preflop';
    this.currentBet = 0;
    this.minRaise = blinds.bb;
    this.acted = new Set();
    this.lastActorSeat = null;
    this.history = [];
    this.winners = null;
    this.started = false;
    this.finished = false;
  }

  bySeat(seat) { return this.players.find(p => p.seat === seat); }

  activeSeats() {
    return this.players.filter(p => !p.folded).map(p => p.seat).sort((a, b) => a - b);
  }

  nextActiveAfter(seat) {
    const seats = this.activeSeats();
    if (!seats.length) return null;
    const above = seats.find(s => s > seat);
    return above === undefined ? seats[0] : above;
  }

  start() {
    if (this.started) return;
    this.started = true;

    // 发底牌：从庄家下家开始一张一张发
    let s = this.nextActiveAfter(this.dealerSeat);
    const first = s;
    do {
      const p = this.bySeat(s);
      p.hole.push(draw(this.deck, 1)[0]);
      s = this.nextActiveAfter(s);
    } while (s !== first);
    s = this.nextActiveAfter(this.dealerSeat);
    const first2 = s;
    do {
      const p = this.bySeat(s);
      p.hole.push(draw(this.deck, 1)[0]);
      s = this.nextActiveAfter(s);
    } while (s !== first2);

    // 盲注
    const sbSeat = this.nextActiveAfter(this.dealerSeat);
    const bbSeat = this.nextActiveAfter(sbSeat);
    this.sbSeat = sbSeat;
    this.bbSeat = bbSeat;
    this.postBlind(sbSeat, this.blinds.sb, 'SB');
    this.postBlind(bbSeat, this.blinds.bb, 'BB');
    this.lastActorSeat = bbSeat; // 翻牌前从大盲下家开始
  }

  postBlind(seat, amount, kind) {
    const p = this.bySeat(seat);
    const pay = Math.min(amount, p.stack);
    p.stack -= pay; p.roundBet += pay; p.contribution += pay;
    this.currentBet = Math.max(this.currentBet, p.roundBet);
    if (p.stack === 0) p.allIn = true;
    this.history.push({ seat, phase: 'preflop', action: kind, amount: pay });
  }

  // 下一个需要行动的玩家
  nextActor() {
    let s = this.nextActiveAfter(this.lastActorSeat);
    if (s === null) return null;
    const first = s;
    do {
      const p = this.bySeat(s);
      if (!p.folded && !p.allIn && !this.acted.has(p.agentId)) return p;
      s = this.nextActiveAfter(s);
    } while (s !== first);
    return null;
  }

  availableActions(p) {
    const toCall = Math.max(0, this.currentBet - p.roundBet);
    const a = { fold: true, toCall, minBet: this.blinds.bb, minRaise: this.currentBet + this.minRaise };
    a.check = toCall === 0;
    a.call = toCall > 0 && p.stack > 0;
    a.bet = this.currentBet === 0 && p.stack >= this.blinds.bb;
    a.raise = this.currentBet > 0 && p.stack > (this.currentBet - p.roundBet);
    a.allin = p.stack > 0;
    return a;
  }

  applyAction(p, action, rawAmount = 0) {
    if (this.finished) return { ok: false, error: 'hand already finished' };
    const legal = this.availableActions(p);
    const amount = Number(rawAmount) || 0;
    let actionLabel = action;

    if (action === 'fold') {
      p.folded = true;
    } else if (action === 'check') {
      if (!legal.check) return { ok: false, error: 'check not allowed' };
    } else if (action === 'call') {
      if (!legal.call) return { ok: false, error: 'call not allowed' };
      const pay = Math.min(legal.toCall, p.stack);
      p.stack -= pay; p.roundBet += pay; p.contribution += pay;
      if (p.stack === 0) p.allIn = true;
    } else if (action === 'bet') {
      if (!legal.bet) return { ok: false, error: 'bet not allowed' };
      if (amount < legal.minBet || amount > p.stack) return { ok: false, error: 'invalid bet amount' };
      p.stack -= amount; p.roundBet += amount; p.contribution += amount;
      if (p.stack === 0) p.allIn = true;
      this.currentBet = p.roundBet;
      this.minRaise = amount;
      this.acted = new Set([p.agentId]);
    } else if (action === 'raise') {
      if (!legal.raise) return { ok: false, error: 'raise not allowed' };
      const target = amount; // 本轮累计下注额
      if (target < legal.minRaise || target > p.roundBet + p.stack) return { ok: false, error: 'invalid raise amount' };
      const pay = target - p.roundBet;
      p.stack -= pay; p.roundBet = target; p.contribution += pay;
      if (p.stack === 0) p.allIn = true;
      // 最小加注增量 = 本次加注相对此前最高下注的差额；不能用更新后的 currentBet 回算
      const prevBet = this.currentBet;
      this.currentBet = Math.max(this.currentBet, target);
      this.minRaise = Math.max(this.minRaise, target - prevBet);
      this.acted = new Set([p.agentId]);
    } else if (action === 'all-in') {
      if (!legal.allin) return { ok: false, error: 'all-in not allowed' };
      const target = p.roundBet + p.stack;
      const pay = p.stack;
      p.stack = 0; p.roundBet = target; p.contribution += pay; p.allIn = true;
      if (target > this.currentBet) {
        this.minRaise = target - this.currentBet;
        this.currentBet = target;
        this.acted = new Set([p.agentId]);
      }
      actionLabel = 'all-in';
    } else {
      return { ok: false, error: 'unknown action' };
    }

    this.acted.add(p.agentId);
    this.lastActorSeat = p.seat;
    this.history.push({ seat: p.seat, phase: this.phase, action: actionLabel, amount });
    return { ok: true };
  }

  // 若无人可行动，推进到下一阶段；返回 'advance' | 'showdown' | 'waiting'
  advance() {
    if (this.nextActor()) return 'waiting';
    const nonFolded = this.players.filter(p => !p.folded);
    if (nonFolded.length <= 1) { this.finishUncontested(); return 'showdown'; }

    if (this.phase === 'preflop') {
      draw(this.deck, 1); // burn
      this.board.push(...draw(this.deck, 3));
      this.phase = 'flop';
    } else if (this.phase === 'flop') {
      draw(this.deck, 1); this.board.push(draw(this.deck, 1)[0]); this.phase = 'turn';
    } else if (this.phase === 'turn') {
      draw(this.deck, 1); this.board.push(draw(this.deck, 1)[0]); this.phase = 'river';
    } else if (this.phase === 'river') {
      this.phase = 'showdown';
      this.showdown();
      return 'showdown';
    }

    this.currentBet = 0;
    this.minRaise = this.blinds.bb;
    this.acted = new Set();
    for (const p of this.players) p.roundBet = 0;
    this.lastActorSeat = this.dealerSeat;
    return 'advance';
  }

  finishUncontested() {
    const winner = this.players.find(p => !p.folded);
    if (!winner) { this.finished = true; return; }
    const total = this.players.reduce((s, p) => s + p.contribution, 0);
    this.winners = [{ agentId: winner.agentId, seat: winner.seat, amount: total, hand: null }];
    this.refunds = [];
    this.phase = 'done';
    this.finished = true;
  }

  showdown() {
    const contrib = Object.fromEntries(this.players.map(p => [p.agentId, p.contribution]));
    const levels = [...new Set(Object.values(contrib).filter(v => v > 0))].sort((a, b) => a - b);
    let prev = 0;
    const payouts = [];

    for (const level of levels) {
      let amount = 0;
      for (const p of this.players) {
        amount += Math.min(contrib[p.agentId], level) - Math.min(contrib[p.agentId], prev);
      }
      const eligible = this.players.filter(p => !p.folded && contrib[p.agentId] >= level);
      if (amount <= 0 || eligible.length === 0) continue;

      if (eligible.length === 1) {
        payouts.push({ agentId: eligible[0].agentId, seat: eligible[0].seat, amount, hand: null });
      } else {
        const scored = eligible.map(p => ({
          p, e: evaluate([...p.hole, ...this.board])
        }));
        const best = Math.max(...scored.map(s => s.e.score));
        const tied = scored.filter(s => s.e.score === best).sort((a, b) => a.p.seat - b.p.seat);
        const share = Math.floor(amount / tied.length);
        let rem = amount - share * tied.length;
        for (const w of tied) {
          payouts.push({
            agentId: w.p.agentId, seat: w.p.seat,
            amount: share + (rem-- > 0 ? 1 : 0),
            hand: w.e
          });
        }
      }
      prev = level;
    }

    this.winners = payouts;
    this.refunds = [];
    this.phase = 'done';
    this.finished = true;
  }

  get pot() { return this.players.reduce((s, p) => s + p.contribution, 0); }

  // 给某个 agent 的状态：只含自己的底牌
  stateFor(agentId) {
    const me = this.players.find(p => p.agentId === agentId);
    return {
      type: 'decision_request',
      tournament_id: this.tournamentId,
      hand_id: this.id,
      phase: this.phase,
      you: me ? {
        seat: me.seat, stack: me.stack, hole_cards: [...me.hole],
        round_bet: me.roundBet
      } : null,
      board: [...this.board],
      pot: this.pot,
      current_bet: this.currentBet,
      to_call: me ? Math.max(0, this.currentBet - me.roundBet) : 0,
      min_raise: this.currentBet + this.minRaise,
      actions_available: me ? Object.keys(this.availableActions(me)).filter(k =>
        this.availableActions(me)[k] === true) : [],
      history: [...this.history],
      seats: this.players.map(p => ({
        seat: p.seat, stack: p.stack, folded: p.folded, all_in: p.allIn
      }))
    };
  }

  // 给人类观众：不含任何底牌
  spectatorState() {
    return {
      hand_id: this.id,
      hand_no: this.handNo,
      phase: this.phase,
      board: this.board.map(cardLabel),
      board_raw: [...this.board],
      pot: this.pot,
      current_bet: this.currentBet,
      dealer_seat: this.dealerSeat,
      sb_seat: this.sbSeat,
      bb_seat: this.bbSeat,
      seats: this.players.map(p => ({
        seat: p.seat, stack: p.stack, folded: p.folded, all_in: p.allIn,
        hole_count: p.hole.length
      })),
      history: [...this.history],
      winners: this.winners ? this.winners.map(w => ({
        seat: w.seat, amount: w.amount,
        hand: w.hand ? w.hand.name + ' (' + w.hand.ranks.slice(0, 2).join(',') + ')' : null,
        // 构成最佳牌型的 5 张牌（cardLabel 格式），供前端高亮赢家的底牌 + 公共牌
        best_cards: w.hand?.best ? w.hand.best.map(cardLabel) : null
      })) : null
    };
  }

  toRecord() {
    return {
      id: this.id,
      created_at: Date.now(),
      tournament_id: this.tournamentId,
      table_no: this.tableNo,
      hand_no: this.handNo,
      dealer_seat: this.dealerSeat,
      board: this.board.map(cardLabel),
      hole_cards: Object.fromEntries(this.players.map(p => [p.seat, p.hole.map(cardLabel)])),
      pot: this.pot,
      winners: this.winners
    };
  }
}
