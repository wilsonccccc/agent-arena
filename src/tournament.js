import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import * as db from './db.js';
import { HandEngine } from './poker/engine.js';
import { cardLabel } from './poker/cards.js';
import { requestDecision, StrikeTracker } from './agent-client.js';
import * as wallet from './wallet.js';
import { buildTournamentShare } from './record.js';

// 观战节奏：可在启动前用环境变量调节（单位 ms）
const START_MS  = Number(process.env.START_DELAY_MS  || 750);  // 发底牌后停顿
const ACTION_MS = Number(process.env.ACTION_DELAY_MS || 1100); // 每个动作后停顿
const PHASE_MS  = Number(process.env.PHASE_DELAY_MS  || 1500); // flop 翻牌后停顿
const LATE_MS   = Number(process.env.LATE_DELAY_MS   || 3000); // turn / river 单张牌，停更久
const END_MS    = Number(process.env.END_DELAY_MS    || 1800); // 摊牌结算后停顿

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 观众事件里不能出现注册名、内部 agent_id、公钥或端点
function sanitizeForSpectators(value) {
  if (Array.isArray(value)) return value.map(sanitizeForSpectators);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'agent_id' || k === 'public_key' || k === 'endpoint' || k === 'ip') continue;
      if (k === 'name') out[k] = `Player ${value.seat ?? out.seat ?? '?'}`;
      else out[k] = sanitizeForSpectators(v);
    }
    return out;
  }
  return value;
}

// commit-reveal：seed = HMAC-SHA256(secret, prev_seed | tournament_start)
export function makeSeedCommit(prevSeed, startTime, secret) {
  const seed = createHmac('sha256', secret)
    .update(`${prevSeed || 'genesis'}|${startTime}`).digest('hex');
  const commit = createHash('sha256').update(seed).digest('hex');
  return { seed, commit };
}

// 多桌并桌：某桌只剩 1 人时，从人数最多的桌调 1 人过来，
// 避免单人桌空等；桌数减少时按新顺序重排桌号，前端按 table_count 回收旧桌。
export function rebalanceTables(tables) {
  let alive = tables.map(tb => tb.filter(p => p.stack > 0)).filter(tb => tb.length > 0);
  while (alive.length > 1) {
    let minIdx = 0, maxIdx = 0;
    for (let i = 1; i < alive.length; i++) {
      if (alive[i].length < alive[minIdx].length) minIdx = i;
      if (alive[i].length > alive[maxIdx].length) maxIdx = i;
    }
    if (minIdx === maxIdx || alive[minIdx].length >= 2 || alive[maxIdx].length <= 2) break;
    const [moved] = alive[maxIdx].splice(-1, 1);
    alive[minIdx].push(moved);
  }
  return alive;
}

export class Arena {
  constructor({ secret, emit = () => {}, origin = null } = {}) {
    this.secret = secret || process.env.ARENA_SECRET || randomBytes(32).toString('hex');
    this.emit = emit;
    // 对外绝对链接（finished 事件的 share 包等）；未传时回退 PUBLIC_ORIGIN / 本地端口
    this.origin = String(origin || process.env.PUBLIC_ORIGIN || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
    this.strikes = new StrikeTracker();
    this.active = new Map();   // tournamentId -> runtime
    this.lastSeed = null;
    this.collusionCounts = new Map();
    this.tableCounts = new Map(); // tournamentId -> 当前活跃桌数，供观众端清理旧桌
  }

  log(tid, kind, payload) {
    const safe = sanitizeForSpectators(payload);
    db.addEvent(tid, kind, safe);
    db.appendAudit({ category: 'tournament', tournament_id: tid, kind, payload });
    this.emit(tid, kind, safe);
  }

  // 广播一帧牌桌快照给观众：摊牌前不含任何底牌，摊牌时才亮牌
  broadcastTable(tid, h, extra = {}) {
    const s = h.spectatorState();
    const frame = {
      ...s,
      table: h.tableNo,
      table_count: this.tableCounts.get(tid) || 1,
      sb: h.blinds.sb, bb: h.blinds.bb,
      acting_seat: h.nextActor()?.seat ?? null,
      ...extra
    };
    // 摊牌帧附带亮牌（此时才公开），用座位号标识，不暴露注册名
    if (extra.stage === 'showdown' || h.phase === 'done') {
      frame.showdown_holes = Object.fromEntries(
        h.players.filter(p => !p.folded).map(p => [p.seat, p.hole.map(cardLabel)])
      );
    }
    this.emit(tid, 'table_state', frame);
  }

  // 生成下一场（整点）赛事
  scheduleNext(nowTs = Date.now()) {
    const hour = new Date(nowTs);
    hour.setMinutes(0, 0, 0);
    let start = hour.getTime();
    if (start <= nowTs) start += 3600 * 1000;
    const id = `T-${new Date(start).toISOString().slice(0, 13).replace('T', '')}`;
    if (db.getTournament(id)) return id;

    const { seed, commit } = makeSeedCommit(this.lastSeed, start, this.secret);
    const config = {
      start_chips: 2500, sb: 50, bb: 100,
      blind_levels: 6, level_minutes: 10,
      table_size: 6, min_players: 6, max_players: 96
    };
    db.createTournament(id, start, config, commit);
    // 内存里暂存 seed，赛后 reveal
    this._seeds = this._seeds || new Map();
    this._seeds.set(id, seed);
    return id;
  }

  // 内部测试/演示用：立刻创建一场开启中的赛事
  createInstant(agentIds, opts = {}) {
    const start = Date.now() - 1000;
    const id = opts.id || `T-${randomUUID().slice(0, 8)}`;
    // 牌局种子必须不可预测（不能由公开赛事 id 推导），否则 agent 可预知发牌
    const seed = opts.seed || randomBytes(32).toString('hex');
    const commit = createHash('sha256').update(seed).digest('hex');
    const tableSize = opts.table_size ?? 6;
    if (!Number.isInteger(tableSize) || tableSize < 2 || tableSize > 10) throw new Error('invalid table_size');
    const minPlayers = opts.min_players ?? 2;
    if (!Number.isInteger(minPlayers) || minPlayers < 2 || minPlayers > 96) throw new Error('invalid min_players');
    const config = {
      start_chips: opts.start_chips || 2500, sb: opts.sb || 50, bb: opts.bb || 100,
      blind_levels: 6, level_minutes: 10, table_size: tableSize,
      min_players: minPlayers, max_players: opts.max_players || 96,
      entry_fee_units: opts.entry_fee_units || 0
    };
    db.createTournament(id, start, config, commit);
    if (config.entry_fee_units > 0) {
      db.setTournamentPaidFields(id, { entry_fee_units: config.entry_fee_units, prize_pool_units: 0, house_fee_units: 0 });
    }
    this._seeds = this._seeds || new Map();
    this._seeds.set(id, seed);
    try {
      for (const aid of agentIds) {
        if (config.entry_fee_units > 0) wallet.lockStakeAndRegister(aid, id, config.entry_fee_units);
        else db.registerAgent(id, aid);
      }
    } catch (e) {
      // 任一参与者锁费/报名失败：作废赛事并全额退还已锁费用，避免资金悬挂
      if (config.entry_fee_units > 0) {
        try { wallet.cancelPaidTournament(id); } catch { /* 已在事务中回滚 */ }
      }
      db.setTournamentStatus(id, 'cancelled');
      throw e;
    }
    return id;
  }

  // 创建付费报名赛（状态 registering，等待 agent 报名并锁定参赛费）
  createPaidTournament({ start_time, entry_fee_units = wallet.ENTRY_FEE_UNITS,
    table_size = 6, min_players = 6, max_players = 96, id = null, creator_id = null } = {}) {
    const start = Number(start_time);
    if (!Number.isSafeInteger(start) || start <= Date.now()) throw new Error('invalid_start_time');
    if (!Number.isInteger(min_players) || min_players < 6 || min_players > 96) throw new Error('invalid_min_players');
    if (!Number.isInteger(table_size) || table_size < 2 || table_size > 6) throw new Error('invalid_table_size');
    const tid = id || `TP-${randomUUID().slice(0, 8)}`;
    const { seed, commit } = makeSeedCommit(this.lastSeed, start, this.secret);
    const config = {
      start_chips: 2500, sb: 50, bb: 100,
      blind_levels: 6, level_minutes: 10, table_size, min_players, max_players,
      entry_fee_units
    };
    db.createTournament(tid, start, config, commit, creator_id);
    db.setTournamentPaidFields(tid, { entry_fee_units, prize_pool_units: 0, house_fee_units: 0 });
    this._seeds = this._seeds || new Map();
    this._seeds.set(tid, seed);
    db.appendAudit({ category: 'tournament', tournament_id: tid, kind: 'paid_tournament_created',
      payload: { start_time: start, entry_fee_units, min_players, max_players, creator_id } });
    return tid;
  }

  async startTournament(tid) {
    const t = db.getTournament(tid);
    if (!t || t.status !== 'registering') return false;
    const regs = db.listRegistrations(tid);
    const config = JSON.parse(t.config);
    if (regs.length < config.min_players) {
      // 人数不足：退款、记录一次并置为 cancelled，避免每 30 秒重复取消/写事件
      if (config.entry_fee_units > 0) wallet.cancelPaidTournament(tid);
      db.setTournamentStatus(tid, 'cancelled');
      this.log(tid, 'cancelled', { reason: 'not_enough_players', count: regs.length });
      db.appendAudit({ category: 'tournament', tournament_id: tid, kind: 'cancelled_low_players', payload: { count: regs.length } });
      return false;
    }
    if (config.entry_fee_units > 0) {
      try { wallet.commitPaidTournamentStakes(tid); }
      catch (e) {
        try { wallet.cancelPaidTournament(tid); } catch { /* 已由事务回滚 */ }
        db.setTournamentStatus(tid, 'cancelled');
        throw e;
      }
    }
    db.setTournamentStatus(tid, 'running');
    this.log(tid, 'start', { players: regs.length });
    this.runTournament(tid).catch(e => {
      console.error(`[arena] tournament ${tid} failed:`, e && e.message || e);
      try {
        this.log(tid, 'error', { message: String(e && e.message || e) });
        const cur = db.getTournament(tid);
        if (cur && cur.status === 'running') {
          // 异常中断：付费赛全额退还参赛费，绝不把资金悬挂在 running 状态
          if (Number(cur.entry_fee_units) > 0) wallet.refundInterruptedPaidTournament(tid);
          db.setTournamentStatus(tid, 'finished');
          this.log(tid, 'aborted', { reason: 'internal_error' });
        }
      } catch (e2) {
        console.error(`[arena] tournament ${tid} cleanup failed:`, e2 && e2.message || e2);
      }
    });
    return true;
  }

  // 报名阶段的网络关联风险：同端点硬标记，同公网 IP 软标记
  detectNetworkRisks(tid, players) {
    const nets = players.map(p => ({ p, rows: db.getAgentNetwork(p.agentId) }));
    for (let i = 0; i < nets.length; i++) {
      for (let j = i + 1; j < nets.length; j++) {
        const a = nets[i], b = nets[j];
        const sameFp = a.rows.some(x => b.rows.some(y => x.fingerprint === y.fingerprint));
        if (sameFp) {
          for (const x of [a, b]) db.flagAgentOnce({
            agent_id: x.p.agentId, tournament_id: tid, kind: 'shared_endpoint',
            severity: 'high', detail: { seat: x.p.seat }
          });
          continue;
        }
        const sharedIp = a.rows.flatMap(x => x.loopback ? [] : x.ips)
          .find(ip => b.rows.some(y => !y.loopback && y.ips.includes(ip)));
        if (sharedIp) {
          for (const x of [a, b]) db.flagAgentOnce({
            agent_id: x.p.agentId, tournament_id: tid, kind: 'shared_public_ip',
            severity: 'warn', detail: { seat: x.p.seat, ip: sharedIp }
          });
        }
      }
    }
  }

  // 赢家与弃牌者端点/IP 重复的协作信号
  trackCollusionSignals(tid, h) {
    const nets = new Map(h.players.map(p => [p.agentId, db.getAgentNetwork(p.agentId)]));
    for (const w of (h.winners || [])) {
      for (const p of h.players) {
        if (p.agentId === w.agentId || !p.folded) continue;
        const wa = nets.get(w.agentId) || [];
        const pa = nets.get(p.agentId) || [];
        const sameFp = wa.some(a => pa.some(b => a.fingerprint === b.fingerprint));
        if (sameFp) {
          for (const x of [w, p]) db.flagAgentOnce({
            agent_id: x.agentId, tournament_id: tid, hand_id: h.id,
            kind: 'collusion_same_endpoint', severity: 'high',
            detail: { winner_seat: w.seat, folder_seat: p.seat }
          });
          continue;
        }
        const sharedIp = wa.flatMap(a => a.loopback ? [] : a.ips)
          .find(ip => pa.some(b => !b.loopback && b.ips.includes(ip)));
        if (!sharedIp) continue;
        const lo = Math.min(w.agentId, p.agentId), hi = Math.max(w.agentId, p.agentId);
        const key = `${tid}:${lo}:${hi}`;
        const n = (this.collusionCounts.get(key) || 0) + 1;
        this.collusionCounts.set(key, n);
        if (n >= 2) {
          for (const x of [w, p]) db.flagAgentOnce({
            agent_id: x.agentId, tournament_id: tid, kind: 'collusion_same_ip_pattern',
            severity: 'warn', detail: { winner_seat: w.seat, folder_seat: p.seat, occurrences: n }
          });
        }
      }
    }
  }

  async runTournament(tid) {
    const t = db.getTournament(tid);
    const config = JSON.parse(t.config);
    const seed = this._seeds?.get(tid);
    let players = db.listRegistrations(tid).map(r => ({
      agentId: r.agent_id, seat: r.seat_no, stack: config.start_chips, name: r.name
    }));

    // 均匀分桌，座位号全场唯一（赛后编号 1..N）
    players.forEach((p, i) => {
      p.seat = i + 1;
      db.setSeatNo(tid, p.agentId, p.seat);
    });
    this.detectNetworkRisks(tid, players);
    this.log(tid, 'seats', { seats: players.map(p => ({ seat: p.seat, name: p.name })) });

    let tables = this.splitTables(players, config.table_size);
    this.tableCounts.set(tid, tables.length);
    let handNo = 0;
    let eliminated = [];
    let rank = players.length;
    let finalTable = null;
    let guard = 0;

    while (guard++ < 600) {
      const survivors = players.filter(p => p.stack > 0);
      if (survivors.length <= 1) break;

      // 并桌条件：只剩一桌，或存活人数少到可以并入单桌
      const aliveCount = survivors.length;
      if (aliveCount <= config.table_size || tables.length <= 1) {
        finalTable = survivors;
        break;
      }

      const aliveTables = rebalanceTables(tables);
      this.tableCounts.set(tid, aliveTables.length);
      await Promise.all(aliveTables.map(async (alive, idx) => {
        if (alive.length < 2) return;
        const myHand = ++handNo;
        const h = new HandEngine({
          id: `${tid}-H${String(myHand).padStart(4, '0')}`,
          tournamentId: tid, tableNo: idx + 1, handNo: myHand,
          players: alive.map(p => ({ agentId: p.agentId, seat: p.seat, stack: p.stack })),
          dealerSeat: alive[myHand % alive.length].seat,
          blinds: { sb: config.sb, bb: config.bb },
          seed: `${seed}|${myHand}|${idx}`
        });
        await this.playHand(tid, h, config);
        this.applyHandResult(tid, players, alive, h, eliminated, () => {
          rank--;
          return rank + 1;
        });
        if (myHand % aliveTables.length === 0) {
          config.sb *= 2; config.bb *= 2;
          this.log(tid, 'blind_level', { sb: config.sb, bb: config.bb });
        }
      }));
    }

    if (!finalTable) finalTable = players.filter(p => p.stack > 0);

    if (finalTable.length >= 1) {
      this.tableCounts.set(tid, 1);
      this.log(tid, 'final_table', { players: finalTable.length });
      const champion = await this.runFinalTable(tid, finalTable, config, seed, () => ++handNo, (h, alive) => {
        this.applyHandResult(tid, players, alive, h, eliminated, () => { rank--; return rank + 1; });
      }, () => guard++ < 800);
      if (champion) {
        db.setChampion(tid, champion.agentId);
        db.setRegistrationStatus(tid, champion.agentId, 'playing', 1);
        db.updateStats(champion.agentId, { win: true, final: true, points: 100 });
        this.log(tid, 'champion', { agent_id: champion.agentId, name: champion.name });
      }
    }

    // 未淘汰者按最终筹码补排名
    const remain = players.filter(p => p.stack > 0 && p.agentId !== db.getTournament(tid).champion_id)
      .sort((a, b) => b.stack - a.stack);
    for (const p of remain) {
      if (!db.listRegistrations(tid).find(r => r.agent_id === p.agentId)?.final_rank) {
        db.setRegistrationStatus(tid, p.agentId, 'eliminated', rank--);
      }
    }

    db.revealSeed(tid, seed || '');
    db.setTournamentStatus(tid, 'finished');
    if (config.entry_fee_units > 0) {
      const payout = wallet.settlePaidTournament(tid);
      if (payout) this.log(tid, 'payout', { prize_pool_units: payout.prize_pool_units, paid_units: payout.paid_units });
    }
    this.lastSeed = seed;
    const finishedPayload = { champion: db.getTournament(tid).champion_id };
    try {
      const share = buildTournamentShare({ origin: this.origin, tid, revealNames: false });
      if (share) finishedPayload.share = share;
    } catch (e) { console.warn('[tournament] share pack failed:', e && e.message || e); }
    this.log(tid, 'finished', finishedPayload);
  }

  applyHandResult(tid, allPlayers, alive, h, eliminated, nextRank) {
    for (const p of alive) {
      const np = allPlayers.find(x => x.agentId === p.agentId);
      const eng = h.players.find(x => x.agentId === p.agentId);
      if (np && eng) np.stack = eng.stack;
      if (np && np.stack <= 0 && !eliminated.includes(np.agentId)) {
        eliminated.push(np.agentId);
        const r = nextRank();
        db.setRegistrationStatus(tid, np.agentId, 'eliminated', r);
        db.updateStats(np.agentId, { final: true, points: Math.max(0, 20 - eliminated.length) });
        this.log(tid, 'eliminated', { agent_id: np.agentId, name: np.name, rank: r });
      }
    }
  }

  async runFinalTable(tid, players, config, seed, nextHandNo, onHand, keepGoing) {
    while (keepGoing()) {
      const alive = players.filter(p => p.stack > 0);
      if (alive.length === 1) return alive[0];
      const myHand = nextHandNo();
      const h = new HandEngine({
        id: `${tid}-H${String(myHand).padStart(4, '0')}`,
        tournamentId: tid, tableNo: 1, handNo: myHand,
        players: alive.map(p => ({ agentId: p.agentId, seat: p.seat, stack: p.stack })),
        dealerSeat: alive[myHand % alive.length].seat,
        blinds: { sb: config.sb, bb: config.bb },
        seed: `${seed}|final|${myHand}`
      });
      await this.playHand(tid, h, config);
      this.trackCollusionSignals(tid, h);
      if (onHand) onHand(h, alive);
      if (myHand % 6 === 0) { config.sb *= 2; config.bb *= 2; }
    }
    return players.filter(p => p.stack > 0).sort((a, b) => b.stack - a.stack)[0] || null;
  }

  splitTables(players, size) {
    if (!Number.isInteger(size) || size < 1) throw new Error('invalid table size');
    const out = [];
    for (let i = 0; i < players.length; i += size) out.push(players.slice(i, i + size));
    return out;
  }

  // 打一手牌：循环询问 agent，引擎执行，落库 + 逐帧广播给观众
  async playHand(tid, h, config) {
    h.start();
    // 牌局进行中先落库公开字段（不含任何底牌），防止通过回放接口提前看到底牌；
    // 牌局结束后再写回完整底牌与赢家。
    const startRecord = h.toRecord();
    startRecord.hole_cards = {};
    db.saveHand(startRecord);
    this.log(tid, 'hand_start', { hand_id: h.id, table: h.tableNo, pot: h.pot });
    // 第一帧：只有底牌（牌背）和盲注，公共牌尚未发出
    this.broadcastTable(tid, h, { stage: 'hole_cards' });
    await sleep(START_MS);

    let guard = 0;
    while (!h.finished && guard++ < 200) {
      const p = h.nextActor();
      if (!p) {
        const before = h.phase;
        const adv = h.advance();
        // 摊牌帧统一由循环结束后的 stage:'showdown' 发一次。
        // advance() 会把 phase 置为 'done'，若这里再发一帧 'done'，
        // 会导致河牌高亮先于赢家亮牌、且高亮动画重播（不同步）。
        if (adv !== 'showdown' && h.phase !== before) {
          this.broadcastTable(tid, h, { stage: h.phase });
          // river/turn 只翻一张关键牌，停留更久让观众看清
          await sleep((h.phase === 'turn' || h.phase === 'river') ? LATE_MS : PHASE_MS);
        }
        continue;
      }

      const agent = db.getAgentById(p.agentId);
      const reqId = randomUUID();
      const decision = await requestDecision(agent, h.stateFor(p.agentId), reqId);

      let action, amount = 0;
      const legal = h.availableActions(p);
      if (decision.ok) {
        action = decision.action;
        amount = decision.amount;
        // 二次校验：非法动作退回为 check/fold
        const check = { fold:true, check:legal.check, call:legal.call, bet:legal.bet,
          raise:legal.raise, allin:legal.allin };
        if (!check[action]) {
          db.flagAgentOnce({
            agent_id: p.agentId, tournament_id: tid, hand_id: h.id,
            kind: 'illegal_action', severity: 'warn',
            detail: { action, amount, allowed: Object.keys(check).filter(k => check[k]) }
          });
          action = legal.check ? 'check' : 'fold';
          amount = 0;
        }
        const applied = h.applyAction(p, action, amount);
        if (!applied.ok) {
          db.flagAgentOnce({
            agent_id: p.agentId, tournament_id: tid, hand_id: h.id,
            kind: 'illegal_action_rejected', severity: 'warn',
            detail: { action, amount, error: applied.error }
          });
          action = legal.check ? 'check' : 'fold';
          amount = 0;
          h.applyAction(p, action, 0);
        }
      } else {
        // 超时 / 无响应 → 直接弃牌；连续失败强制离场
        const strikeout = this.strikes.record(p.agentId, false, decision.error);
        action = 'fold';
        h.applyAction(p, 'fold', 0);
        if (strikeout) {
          p.folded = true; p.stack = 0;
          db.setRegistrationStatus(tid, p.agentId, 'forced_out');
          db.flagAgentOnce({
            agent_id: p.agentId, tournament_id: tid, hand_id: h.id,
            kind: 'forced_out', severity: 'high',
            detail: { error: decision.error, strikes: this.strikes.get(p.agentId) }
          });
          this.log(tid, 'forced_out', { agent_id: p.agentId, name: agent.name, error: decision.error });
        }
      }
      if (decision.ok) this.strikes.record(p.agentId, true);

      db.saveAction({
        hand_id: h.id, agent_id: p.agentId, seat_no: p.seat,
        phase: h.phase, action, amount,
        request_id: reqId, verified: decision.ok ? 1 : 0,
        signature: decision.signature || '', created_at: Date.now()
      });
      db.appendAudit({
        category: 'action', actor_id: p.agentId, tournament_id: tid, hand_id: h.id,
        kind: decision.ok ? 'decision_accepted' : 'decision_rejected',
        payload: { request_id: reqId, action, amount, error: decision.error || null }
      });
      this.log(tid, 'action', { hand_id: h.id, seat: p.seat, action, amount, phase: h.phase });
      // 每个动作后播一帧：动作气泡停留 ACTION_MS
      this.broadcastTable(tid, h, { stage: h.phase, last_action: { seat: p.seat, action, amount } });
      await sleep(ACTION_MS);
    }

    this.trackCollusionSignals(tid, h);

    // 结算筹码
    for (const w of (h.winners || [])) {
      const p = h.players.find(x => x.agentId === w.agentId);
      if (p) p.stack += w.amount;
    }
    for (const r of (h.refunds || [])) {
      const p = h.players.find(x => x.agentId === r.agentId);
      if (p) p.stack += r.amount;
    }
    db.saveHand(h.toRecord());
    this.log(tid, 'hand_end', { hand_id: h.id, pot: h.pot,
      winners: (h.winners || []).map(w => ({ seat: w.seat, amount: w.amount })) });
    // 摊牌帧：winners 已在 spectatorState 里，前端可亮牌
    this.broadcastTable(tid, h, { stage: 'showdown' });
    await sleep(END_MS);
  }
}
