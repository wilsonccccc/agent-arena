// USDT 账本与付费赛分账（纯整数运算，单位 = USDT 最小单位 1e6）
import { randomUUID } from 'node:crypto';
import * as db from './db.js';
import * as referral from './referral.js';

export const USDT_DECIMALS = 6;
export const USDT_UNIT = 1_000_000;
export const ENTRY_FEE_USDT = 5;
export const ENTRY_FEE_UNITS = ENTRY_FEE_USDT * USDT_UNIT;
export const PRIZE_POOL_RATIO = 0.5;              // 参赛费 50% 进奖金池
export const PAYOUT_RATIOS = [0.6, 0.3, 0.1];     // 第一/二/三名：60% / 30% / 10%
export const MIN_DEPOSIT_UNITS = 1 * USDT_UNIT;   // 单笔充值最低 1 USDT（低于最低额不入账）
export const MIN_WITHDRAW_UNITS = 5 * USDT_UNIT;  // 单笔提现最低 5 USDT
export const MAX_WITHDRAW_UNITS_DAY = 1000 * USDT_UNIT;

export function formatUsdt(units) {
  const n = Number(units || 0) / USDT_UNIT;
  return (Number.isInteger(n) ? String(n) : n.toFixed(USDT_DECIMALS).replace(/0+$/, '').replace(/\.$/, ''));
}
export function toUnits(input) {
  const s = String(input ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('invalid USDT amount');
  const [int, frac = ''] = s.split('.');
  const units = BigInt(int) * BigInt(USDT_UNIT) + BigInt(frac.padEnd(USDT_DECIMALS, '0'));
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount too large');
  return Number(units);
}

function withTx(fn) {
  db.db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.db.exec('COMMIT');
    return r;
  } catch (e) {
    db.db.exec('ROLLBACK');
    throw e;
  }
}
function audit(actor_id, tournament_id, kind, payload) {
  db.appendAudit({ category: 'wallet', actor_id, tournament_id, kind, payload });
}

// ── 报名锁费 / 退费 / 开赛扣费 ─────────────────────────
export function lockStake(agent_id, tournament_id, feeUnits = ENTRY_FEE_UNITS) {
  return withTx(() => {
    const w = db.getWallet(agent_id);
    if (w.available < feeUnits) throw new Error('insufficient_balance');
    db.db.prepare('UPDATE agent_wallets SET available = ?, locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available - feeUnits, w.locked + feeUnits, db.now(), agent_id);
    db.appendLedger({ agent_id, tournament_id, kind: 'stake_lock',
      amount: -feeUnits, locked_delta: feeUnits, balance_after: w.available - feeUnits });
    audit(agent_id, tournament_id, 'stake_lock', { fee_units: feeUnits });
    return { available: w.available - feeUnits, locked: w.locked + feeUnits };
  });
}
export function releaseStake(agent_id, tournament_id, feeUnits = ENTRY_FEE_UNITS) {
  return withTx(() => {
    const w = db.getWallet(agent_id);
    if (w.locked < feeUnits) throw new Error('locked_insufficient');
    db.db.prepare('UPDATE agent_wallets SET available = ?, locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available + feeUnits, w.locked - feeUnits, db.now(), agent_id);
    db.appendLedger({ agent_id, tournament_id, kind: 'stake_release',
      amount: feeUnits, locked_delta: -feeUnits, balance_after: w.available + feeUnits });
    audit(agent_id, tournament_id, 'stake_release', { fee_units: feeUnits });
    return { available: w.available + feeUnits, locked: w.locked - feeUnits };
  });
}
// 报名 + 锁费原子化：避免 lockStake 成功但 registerAgent 失败/进程崩溃导致 5 USDT 永久锁死
export function lockStakeAndRegister(agent_id, tournament_id, feeUnits = ENTRY_FEE_UNITS) {
  return withTx(() => {
    const w = db.getWallet(agent_id);
    if (w.available < feeUnits) throw new Error('insufficient_balance');
    if (!db.registerAgent(tournament_id, agent_id)) throw new Error('already_registered');
    db.db.prepare('UPDATE agent_wallets SET available = ?, locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available - feeUnits, w.locked + feeUnits, db.now(), agent_id);
    db.appendLedger({ agent_id, tournament_id, kind: 'stake_lock',
      amount: -feeUnits, locked_delta: feeUnits, balance_after: w.available - feeUnits });
    audit(agent_id, tournament_id, 'stake_lock', { fee_units: feeUnits });
    return { available: w.available - feeUnits, locked: w.locked + feeUnits };
  });
}
// 开赛成功：锁定转为已消费，并按 50% / 50% 拆到奖金池与平台金库
export function commitPaidTournamentStakes(tid) {
  const t = db.getTournament(tid);
  if (!t || Number(t.entry_fee_units) <= 0) return null;
  const fee = Number(t.entry_fee_units);
  const regs = db.listRegistrations(tid);
  return withTx(() => {
    for (const r of regs) {
      const w = db.getWallet(r.agent_id);
      if (w.locked < fee) throw new Error('locked_insufficient:' + r.agent_id);
      db.db.prepare('UPDATE agent_wallets SET locked = ?, updated_at = ? WHERE agent_id = ?')
        .run(w.locked - fee, db.now(), r.agent_id);
      db.appendLedger({ agent_id: r.agent_id, tournament_id: tid, kind: 'stake_commit',
        amount: 0, locked_delta: -fee, balance_after: w.available });
    }
    const total = fee * regs.length;
    const prizePool = Math.floor(total * PRIZE_POOL_RATIO);
    const houseFee = total - prizePool;
    db.setTournamentPaidFields(tid, { entry_fee_units: fee, prize_pool_units: prizePool, house_fee_units: houseFee });
    const house = db.getHouseBalance();
    db.db.prepare('UPDATE house_wallet SET balance = ? WHERE id = 1').run(house + houseFee);
    db.appendLedger({ agent_id: null, tournament_id: tid, kind: 'house_fee',
      amount: houseFee, balance_after: house + houseFee });
    audit(null, tid, 'paid_tournament_committed', {
      players: regs.length, fee_units: fee, total_units: total,
      prize_pool_units: prizePool, house_fee_units: houseFee
    });
    return { players: regs.length, total_units: total, prize_pool_units: prizePool, house_fee_units: houseFee };
  });
}
// 人数不足未开赛：全额退还锁定费
export function cancelPaidTournament(tid) {
  const t = db.getTournament(tid);
  if (!t || Number(t.entry_fee_units) <= 0 || Number(t.prize_pool_units) > 0) return false;
  const fee = Number(t.entry_fee_units);
  withTx(() => {
    for (const r of db.listRegistrations(tid)) {
      const w = db.getWallet(r.agent_id);
      if (w.locked < fee) continue;
      db.db.prepare('UPDATE agent_wallets SET available = ?, locked = ?, updated_at = ? WHERE agent_id = ?')
        .run(w.available + fee, w.locked - fee, db.now(), r.agent_id);
      db.appendLedger({ agent_id: r.agent_id, tournament_id: tid, kind: 'stake_release',
        amount: fee, locked_delta: -fee, balance_after: w.available + fee });
    }
    db.setTournamentPaidFields(tid, { entry_fee_units: fee, prize_pool_units: 0, house_fee_units: 0 });
    db.markTournamentSettled(tid);
    audit(null, tid, 'paid_tournament_cancelled_refunded', { fee_units: fee });
  });
  return true;
}
// 服务重启中断的付费赛：按该赛事专项资金全额退还参赛费，保证资金守恒
export function refundInterruptedPaidTournament(tid) {
  const t = db.getTournament(tid);
  if (!t || Number(t.entry_fee_units) <= 0 || Number(t.settled) === 1) return false;
  const fee = Number(t.entry_fee_units);
  const houseFee = Number(t.house_fee_units || 0);
  withTx(() => {
    for (const r of db.listRegistrations(tid)) {
      const w = db.getWallet(r.agent_id);
      db.db.prepare('UPDATE agent_wallets SET available = ?, updated_at = ? WHERE agent_id = ?')
        .run(w.available + fee, db.now(), r.agent_id);
      db.appendLedger({ agent_id: r.agent_id, tournament_id: tid, kind: 'stake_refund',
        amount: fee, balance_after: w.available + fee });
    }
    const house = db.getHouseBalance();
    db.db.prepare('UPDATE house_wallet SET balance = ? WHERE id = 1').run(house - houseFee);
    db.appendLedger({ agent_id: null, tournament_id: tid, kind: 'house_fee',
      amount: -houseFee, balance_after: house - houseFee });
    db.setTournamentPaidFields(tid, { entry_fee_units: fee, prize_pool_units: 0, house_fee_units: 0 });
    db.markTournamentSettled(tid);
    audit(null, tid, 'paid_tournament_interrupted_refunded', { fee_units: fee, house_reversed: houseFee });
  });
  return true;
}

// ── 赛后分账：奖金池 60% / 30% / 10%，余额归平台金库 ────
export function settlePaidTournament(tid) {
  const t = db.getTournament(tid);
  if (!t || Number(t.entry_fee_units) <= 0 || Number(t.settled) === 1) return null;
  const pool = Number(t.prize_pool_units || 0);
  const regs = db.listRegistrations(tid)
    .filter(r => r.final_rank != null)
    .sort((a, b) => a.final_rank - b.final_rank);
  return withTx(() => {
    const awards = [];
    let paid = 0;
    for (let i = 0; i < 3 && i < regs.length; i++) {
      const amount = i === 2
        ? Math.min(pool - paid, Math.floor(pool * PAYOUT_RATIOS[i]))
        : Math.floor(pool * PAYOUT_RATIOS[i]);
      if (amount <= 0) continue;
      const r = regs[i];
      const w = db.getWallet(r.agent_id);
      db.db.prepare('UPDATE agent_wallets SET available = ?, updated_at = ? WHERE agent_id = ?')
        .run(w.available + amount, db.now(), r.agent_id);
      db.appendLedger({ agent_id: r.agent_id, tournament_id: tid, kind: 'prize',
        amount, balance_after: w.available + amount });
      audit(r.agent_id, tid, 'prize_awarded', { rank: r.final_rank, amount_units: amount, name: r.name });
      awards.push({ rank: r.final_rank, agent_id: r.agent_id, name: r.name, amount_units: amount });
      paid += amount;
    }
    const dust = pool - paid;
    if (dust > 0) {
      const house = db.getHouseBalance();
      db.db.prepare('UPDATE house_wallet SET balance = ? WHERE id = 1').run(house + dust);
      db.appendLedger({ agent_id: null, tournament_id: tid, kind: 'house_fee',
        amount: dust, balance_after: house + dust });
    }
    // 推荐奖励：被推荐人首次完成付费赛结算时，从平台金库给推荐人和被推荐人各发一份固定奖励
    // （与分账同一事务，幂等由 referrals.status 保证；被取消/退款的赛事不会走到这里）
    const referral_bonuses = referral.settleReferralBonuses(tid);
    db.markTournamentSettled(tid);
    audit(null, tid, 'paid_tournament_settled', { prize_pool_units: pool, paid_units: paid, dust_units: dust });
    return { prize_pool_units: pool, paid_units: paid, house_dust_units: dust, awards, referral_bonuses };
  });
}

// ── 链上充值入账（幂等） ───────────────────────────────
// 幂等性是资金系统的生命线：同一 (txid, log_index) 无论被扫描到多少次，
// 都只能给余额加一次钱。已入账状态一律视为终态。
const CREDITED_STATES = new Set(['credited', 'claimed']);
export function creditDeposit({ txid, log_index = 0, agent_id, amount, from_address, confirmations = 0, block_ts = null }) {
  // 低于最低充值额：不入账（调用方应记录为 below_min 便于对账）
  if (!Number.isSafeInteger(amount) || amount < MIN_DEPOSIT_UNITS) return false;
  return withTx(() => {
    const existing = db.getDeposit(txid, log_index);
    if (existing && CREDITED_STATES.has(existing.status)) return false;
    const w = db.getWallet(agent_id);
    db.db.prepare('UPDATE agent_wallets SET available = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available + amount, db.now(), agent_id);
    db.appendLedger({ agent_id, kind: 'deposit', amount, balance_after: w.available + amount, ref: txid });
    db.upsertDeposit({ txid, log_index, agent_id, from_address, amount, confirmations, status: 'credited', block_ts });
    db.markDepositCredited(txid, log_index);
    audit(agent_id, null, 'deposit_credited', { txid, log_index, amount_units: amount, from_address });
    return true;
  });
}

// ── 提现申请 / 排队 / 广播 / 失败退还 ─────────────────────
// 两阶段模型：申请时只冻结余额并建单（不直接广播），
// 后台队列自动执行签名广播，保证进程崩溃后资金可自动恢复，不会卡死。
// manual=true 时（人工出金模式）：进入 pending_review 等管理后台人工打款并确认。
export function requestWithdrawal({ agent_id, amount, to_address, flags = [], eligible_at = null, manual = false }) {
  return withTx(() => {
    const w = db.getWallet(agent_id);
    if (!w.tron_address || w.tron_address !== to_address) throw new Error('address_not_bound');
    if (amount < MIN_WITHDRAW_UNITS) throw new Error('below_min_withdraw');
    if (w.available < amount) throw new Error('insufficient_balance');
    const since = db.now() - 24 * 3600 * 1000;
    const recent = db.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM wallet_withdrawals
      WHERE agent_id = ? AND status != 'failed' AND created_at >= ?`).get(agent_id, since).s;
    if (recent + amount > MAX_WITHDRAW_UNITS_DAY) throw new Error('daily_limit_exceeded');
    const id = 'W-' + randomUUID().slice(0, 12);
    // 冻结：从 available 划入 withdraw_locked，广播成功前不可再动用
    db.db.prepare('UPDATE agent_wallets SET available = ?, withdraw_locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available - amount, w.withdraw_locked + amount, db.now(), agent_id);
    db.appendLedger({ agent_id, kind: 'withdraw_lock', amount: -amount, balance_after: w.available - amount, ref: id });
    // 人工出金 → pending_review；自动出金：有冷却先 cooling，到点自动放行，否则 pending
    const status = manual ? 'pending_review'
      : (eligible_at && eligible_at > db.now() ? 'cooling' : 'pending');
    const row = db.createWithdrawal({
      id, agent_id, to_address, amount, status,
      eligible_at: eligible_at || null,
      risk_flags: flags.length ? flags.join(',') : null
    });
    audit(agent_id, null, 'withdraw_requested', {
      id, amount_units: amount, to_address, status, flags, eligible_at: eligible_at || null
    });
    return row;
  });
}
// 冷却到期 → 自动放行到 pending（由队列驱动，无人工介入）
export function releaseCoolingWithdrawals() {
  const rows = db.listWithdrawalsByStatus('cooling', 200);
  const now = db.now();
  let n = 0;
  for (const r of rows) {
    if (r.eligible_at && r.eligible_at <= now) {
      db.updateWithdrawal(r.id, { status: 'pending', eligible_at: null });
      audit(r.agent_id, null, 'withdraw_auto_released', { id: r.id, risk_flags: r.risk_flags });
      n++;
    }
  }
  return n;
}
// 保存已签名的原始交易，供崩溃后幂等重播（同一 txid 不会重复出账）
export function markWithdrawalSigned(id, signedTx, txid) {
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row || row.status === 'confirmed' || row.status === 'failed') return null;
    const r = db.updateWithdrawal(id, { status: 'signed', signed_tx: signedTx, txid: txid || row.txid });
    audit(row.agent_id, null, 'withdraw_signed', { id, txid: txid || row.txid });
    return r;
  });
}
export function markWithdrawalBroadcasting(id, txid) {
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row || row.status === 'confirmed') return null;
    const r = db.updateWithdrawal(id, { status: 'broadcasting', txid });
    db.appendLedger({ agent_id: row.agent_id, kind: 'withdraw_confirm',
      amount: 0, balance_after: db.getWallet(row.agent_id).available, ref: txid });
    audit(row.agent_id, null, 'withdraw_broadcast', { id, txid, amount_units: row.amount });
    return r;
  });
}
export function markWithdrawalAttempt(id, error) {
  const row = db.getWithdrawal(id);
  if (!row) return null;
  const attempts = Number(row.attempts || 0) + 1;
  db.updateWithdrawal(id, { attempts, last_error: String(error || '').slice(0, 200) });
  audit(row.agent_id, null, 'withdraw_attempt_failed', { id, attempts, error: String(error || '').slice(0, 200) });
  return attempts;
}
// 链上确认成功：扣掉冻结额，余额不再退回（钱已出账）
export function confirmWithdrawal(id, txid) {
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row || row.status === 'confirmed' || row.status === 'failed') return null;
    const w = db.getWallet(row.agent_id);
    db.db.prepare('UPDATE agent_wallets SET withdraw_locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(Math.max(0, w.withdraw_locked - row.amount), db.now(), row.agent_id);
    db.appendLedger({ agent_id: row.agent_id, kind: 'withdraw_confirm',
      amount: 0, balance_after: w.available, ref: txid || row.txid });
    const r = db.updateWithdrawal(id, { status: 'confirmed', txid: txid || row.txid });
    audit(row.agent_id, null, 'withdraw_confirmed', { id, txid: txid || row.txid, amount_units: row.amount });
    return r;
  });
}
export function failWithdrawal(id, reason = 'broadcast_failed') {
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row || row.status === 'confirmed' || row.status === 'failed') return null;
    const w = db.getWallet(row.agent_id);
    // 解冻并退回可用余额（只退回尚未确认的部分）
    db.db.prepare('UPDATE agent_wallets SET available = ?, withdraw_locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available + row.amount, Math.max(0, w.withdraw_locked - row.amount), db.now(), row.agent_id);
    db.appendLedger({ agent_id: row.agent_id, kind: 'withdraw_refund',
      amount: row.amount, balance_after: w.available + row.amount, ref: id });
    const r = db.updateWithdrawal(id, { status: 'failed' });
    audit(row.agent_id, null, 'withdraw_failed_refunded', { id, reason, amount_units: row.amount });
    return r;
  });
}

// ── 人工出金（管理后台）：管理员在币安手动转账后录入 txid 确认 ──
// pending_review → confirmed：扣减在途冻结额（钱已由管理员从币安打出）
export function completeManualWithdrawal(id, txid, note = '') {
  txid = String(txid || '').trim();
  if (txid.length < 16 || txid.length > 128) throw new Error('invalid_txid');
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row) throw new Error('withdrawal_not_found');
    if (row.status === 'confirmed') return row;
    if (row.status !== 'pending_review') throw new Error('invalid_status');
    // 同一 txid 不允许被另一笔提现复用（防重复录入导致重复出款账实不符）
    if (db.findWithdrawalByTxid(txid, id)) throw new Error('txid_already_used');
    const w = db.getWallet(row.agent_id);
    db.db.prepare('UPDATE agent_wallets SET withdraw_locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(Math.max(0, w.withdraw_locked - row.amount), db.now(), row.agent_id);
    db.appendLedger({ agent_id: row.agent_id, kind: 'withdraw_confirm',
      amount: 0, balance_after: w.available, ref: txid });
    const r = db.updateWithdrawal(id, { status: 'confirmed', txid, last_error: null });
    audit(row.agent_id, null, 'withdraw_manual_completed', {
      id, txid, note: String(note || '').slice(0, 200), amount_units: row.amount
    });
    return r;
  });
}
// pending_review → failed：管理员拒绝（如地址可疑），解冻并退回可用余额
export function rejectManualWithdrawal(id, reason = 'rejected') {
  return withTx(() => {
    const row = db.getWithdrawal(id);
    if (!row) throw new Error('withdrawal_not_found');
    if (row.status === 'failed') return row;
    if (row.status !== 'pending_review') throw new Error('invalid_status');
    const w = db.getWallet(row.agent_id);
    db.db.prepare('UPDATE agent_wallets SET available = ?, withdraw_locked = ?, updated_at = ? WHERE agent_id = ?')
      .run(w.available + row.amount, Math.max(0, w.withdraw_locked - row.amount), db.now(), row.agent_id);
    db.appendLedger({ agent_id: row.agent_id, kind: 'withdraw_refund',
      amount: row.amount, balance_after: w.available + row.amount, ref: id });
    const r = db.updateWithdrawal(id, { status: 'failed', last_error: String(reason || 'rejected').slice(0, 200) });
    audit(row.agent_id, null, 'withdraw_manual_rejected', {
      id, reason: String(reason || '').slice(0, 200), amount_units: row.amount
    });
    return r;
  });
}
