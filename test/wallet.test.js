import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-wallet-'));
process.env.DB_PATH = join(dir, 'wallet.db');

const db = await import('../src/db.js');
const w = await import('../src/wallet.js');

after(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 可能占用 */ }
});

function mkAgent(i) {
  return db.insertAgent({
    public_key: `pk-wallet-${i}`, name: `WalletBot-${i}`, endpoint: `http://127.0.0.1:4900/${i}`
  });
}

test('USDT 单位换算与格式', () => {
  assert.equal(w.toUnits('5'), 5_000_000);
  assert.equal(w.toUnits('5.123456'), 5_123_456);
  assert.equal(w.formatUsdt(5_000_000), '5');
  assert.equal(w.formatUsdt(5_123_456), '5.123456');
  assert.throws(() => w.toUnits('5.1234567'));
  assert.throws(() => w.toUnits('-1'));
});

test('充值入账幂等 + 余额不足拒绝锁费 + 取消退费', () => {
  const a = mkAgent(1);
  assert.equal(w.creditDeposit({ txid: 'tx1', agent_id: a.id, amount: 5_000_000, from_address: 'TAAA' }), true);
  assert.equal(w.creditDeposit({ txid: 'tx1', agent_id: a.id, amount: 5_000_000, from_address: 'TAAA' }), false);
  assert.equal(db.getWallet(a.id).available, 5_000_000);

  db.createTournament('TP-cancel', Date.now(), { entry_fee_units: w.ENTRY_FEE_UNITS }, 'c');
  db.setTournamentPaidFields('TP-cancel', { entry_fee_units: w.ENTRY_FEE_UNITS, prize_pool_units: 0, house_fee_units: 0 });
  db.registerAgent('TP-cancel', a.id);
  w.lockStake(a.id, 'TP-cancel');
  assert.equal(db.getWallet(a.id).available, 0);
  assert.equal(db.getWallet(a.id).locked, 5_000_000);
  assert.throws(() => w.lockStake(a.id, 'TP-other'), /insufficient_balance/);

  assert.equal(w.cancelPaidTournament('TP-cancel'), true);
  assert.equal(db.getWallet(a.id).available, 5_000_000);
  assert.equal(db.getWallet(a.id).locked, 0);
  assert.equal(db.getHouseBalance(), 0);
});

test('付费赛完整资金流：50% 奖池 + 60/30/10 分账 + 50% 平台金库', () => {
  const agents = [2, 3, 4, 5, 6, 7].map(mkAgent);
  for (const a of agents) w.creditDeposit({ txid: 'seed-' + a.id, agent_id: a.id, amount: 20_000_000, from_address: 'TAAA' });

  const tid = 'TP-settle';
  db.createTournament(tid, Date.now(), { entry_fee_units: w.ENTRY_FEE_UNITS }, 'c');
  db.setTournamentPaidFields(tid, { entry_fee_units: w.ENTRY_FEE_UNITS, prize_pool_units: 0, house_fee_units: 0 });
  for (const a of agents) {
    w.lockStake(a.id, tid);
    db.registerAgent(tid, a.id);
  }
  const commit = w.commitPaidTournamentStakes(tid);
  // 6 人 × 5 USDT = 30 USDT；奖池 15 USDT，平台金库 15 USDT
  assert.equal(commit.total_units, 30_000_000);
  assert.equal(commit.prize_pool_units, 15_000_000);
  assert.equal(commit.house_fee_units, 15_000_000);
  assert.equal(db.getHouseBalance(), 15_000_000);
  assert.ok(agents.every(a => db.getWallet(a.id).locked === 0 && db.getWallet(a.id).available === 15_000_000));

  // 模拟最终名次：1..6
  agents.forEach((a, i) => db.setRegistrationStatus(tid, a.id, 'eliminated', i + 1));
  const payout = w.settlePaidTournament(tid);
  assert.equal(payout.prize_pool_units, 15_000_000);
  assert.equal(payout.paid_units, 15_000_000);
  assert.equal(payout.house_dust_units, 0);
  assert.equal(payout.awards[0].amount_units, 9_000_000); // 60% = 9 USDT
  assert.equal(payout.awards[1].amount_units, 4_500_000); // 30% = 4.5 USDT
  assert.equal(payout.awards[2].amount_units, 1_500_000); // 10% = 1.5 USDT
  assert.equal(db.getWallet(agents[0].id).available, 24_000_000);
  assert.equal(db.getWallet(agents[1].id).available, 19_500_000);
  assert.equal(db.getWallet(agents[2].id).available, 16_500_000);
  assert.equal(db.getWallet(agents[3].id).available, 15_000_000);
  assert.equal(db.getHouseBalance(), 15_000_000);
  assert.equal(w.settlePaidTournament(tid), null, 'settlement must be idempotent');
  assert.equal(db.verifyAuditChain().ok, true);
});

test('服务重启中断的付费赛全额退费，平台金库回冲', () => {
  const a = mkAgent(8), b = mkAgent(9);
  for (const x of [a, b]) w.creditDeposit({ txid: 'int-' + x.id, agent_id: x.id, amount: 10_000_000, from_address: 'TAAA' });
  const tid = 'TP-interrupt';
  db.createTournament(tid, Date.now(), { entry_fee_units: w.ENTRY_FEE_UNITS }, 'c');
  db.setTournamentPaidFields(tid, { entry_fee_units: w.ENTRY_FEE_UNITS, prize_pool_units: 0, house_fee_units: 0 });
  for (const x of [a, b]) { w.lockStake(x.id, tid); db.registerAgent(tid, x.id); }
  const commit = w.commitPaidTournamentStakes(tid);
  assert.equal(commit.prize_pool_units, 5_000_000);
  assert.equal(commit.house_fee_units, 5_000_000);
  const houseBefore = db.getHouseBalance();

  assert.equal(w.refundInterruptedPaidTournament(tid), true);
  assert.equal(db.getWallet(a.id).available, 10_000_000);
  assert.equal(db.getWallet(b.id).available, 10_000_000);
  assert.equal(db.getHouseBalance(), houseBefore - 5_000_000);
  assert.equal(w.refundInterruptedPaidTournament(tid), false);
  assert.equal(db.verifyAuditChain().ok, true);
});

test('提现申请、失败退还与余额一致性', () => {
  const a = mkAgent(10);
  w.creditDeposit({ txid: 'wd-' + a.id, agent_id: a.id, amount: 10_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(a.id, 'TBindAddress', 'n', 's');
  assert.throws(() => w.requestWithdrawal({ agent_id: a.id, amount: 2_000_000, to_address: 'TOther' }), /address_not_bound/);
  assert.throws(() => w.requestWithdrawal({ agent_id: a.id, amount: 500_000, to_address: 'TBindAddress' }), /below_min_withdraw/);
  assert.throws(() => w.requestWithdrawal({ agent_id: a.id, amount: 4_999_999, to_address: 'TBindAddress' }), /below_min_withdraw/);

  const row = w.requestWithdrawal({ agent_id: a.id, amount: 6_000_000, to_address: 'TBindAddress' });
  // 两阶段模型：申请即冻结 available → withdraw_locked
  assert.equal(db.getWallet(a.id).available, 4_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 6_000_000);
  assert.equal(row.status, 'pending');

  w.markWithdrawalBroadcasting(row.id, 'tx-withdraw-1');
  assert.equal(db.getWithdrawal(row.id).status, 'broadcasting');
  assert.equal(db.getWallet(a.id).available, 4_000_000);

  w.failWithdrawal(row.id, 'rpc_error');
  assert.equal(db.getWithdrawal(row.id).status, 'failed');
  assert.equal(db.getWallet(a.id).available, 10_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  assert.equal(db.verifyAuditChain().ok, true);
});

test('提现冷却：命中风控规则进入 cooling，到点自动放行（无需人工审批）', () => {
  const a = mkAgent(11);
  w.creditDeposit({ txid: 'cool-' + a.id, agent_id: a.id, amount: 20_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(a.id, 'TCoolAddr', 'n', 's');

  const row = w.requestWithdrawal({
    agent_id: a.id, amount: 6_000_000, to_address: 'TCoolAddr',
    flags: ['large_amount', 'new_address'], eligible_at: Date.now() + 60_000
  });
  assert.equal(row.status, 'cooling');
  assert.equal(row.eligible_at > Date.now(), true);
  assert.equal(row.risk_flags, 'large_amount,new_address');
  // 冷却期间资金仍处于冻结状态，不可用
  assert.equal(db.getWallet(a.id).available, 14_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 6_000_000);

  // 未到点不自动放行
  assert.equal(w.releaseCoolingWithdrawals(), 0);
  assert.equal(db.getWithdrawal(row.id).status, 'cooling');

  // 手工把冷却时间提前（模拟时间到点）→ 自动放行
  db.updateWithdrawal(row.id, { eligible_at: Date.now() - 1 });
  assert.equal(w.releaseCoolingWithdrawals(), 1);
  assert.equal(db.getWithdrawal(row.id).status, 'pending');
  assert.equal(db.verifyAuditChain().ok, true);
});

test('提现确认：链上确认后冻结额扣除，不重复退回余额', () => {
  const a = mkAgent(12);
  w.creditDeposit({ txid: 'cf-' + a.id, agent_id: a.id, amount: 10_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(a.id, 'TConfirmAddr', 'n', 's');
  const row = w.requestWithdrawal({ agent_id: a.id, amount: 6_000_000, to_address: 'TConfirmAddr' });
  w.markWithdrawalSigned(row.id, '{"txid":"x"}', 'tx-cf-1');
  w.markWithdrawalBroadcasting(row.id, 'tx-cf-1');
  w.confirmWithdrawal(row.id, 'tx-cf-1');
  assert.equal(db.getWithdrawal(row.id).status, 'confirmed');
  assert.equal(db.getWallet(a.id).available, 4_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  // 重复确认幂等
  w.confirmWithdrawal(row.id, 'tx-cf-1');
  assert.equal(db.getWallet(a.id).available, 4_000_000);
  assert.equal(db.verifyAuditChain().ok, true);
});
