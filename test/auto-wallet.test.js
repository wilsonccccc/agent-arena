// 全自动闭环验证：充值自动入账 / 晚绑定自动补认领 / 提现自动排队执行
// 全流程没有任何人工审批节点
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'arena-auto-'));
process.env.DB_PATH = join(dir, 'auto.db');
const PRIV1 = '0000000000000000000000000000000000000000000000000000000000000001';
const PRIV2 = '0000000000000000000000000000000000000000000000000000000000000002';

const db = await import('../src/db.js');
const wallet = await import('../src/wallet.js');
const tron = await import('../src/tron.js');

const cfg = {
  enabled: true, configured: true,
  rpcUrl: 'https://mock.tron.local',
  rpcUrl2: 'https://mock2.tron.local',
  contract: tron.TRON_USDT_CONTRACT,
  platformAddress: tron.deriveTronAddress(PRIV1),
  platformPrivateKey: PRIV1,
  minConfirmations: 19, feeLimit: 10_000_000, apiKey: '', pollMs: 60_000
};
const agentAddr = tron.deriveTronAddress(PRIV2);
// 每个 agent 使用独立地址（P0-4 起同一 TRON 地址只能绑定一个 agent）
const addrFrom = (hex) => tron.deriveTronAddress(hex.padStart(64, '0'));

// 可控的链上事件队列
let events = [];
let broadcasts = [];
const originalFetch = globalThis.fetch;

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (path.includes('/transactions/trc20')) {
    return { ok: true, json: async () => ({ success: true, data: events }) };
  }
  if (path.includes('/wallet/triggercontract')) {
    const raw = createHash('sha256').update(body.parameter).digest('hex');
    return { ok: true, json: async () => ({
      raw_data_hex: raw,
      txID: createHash('sha256').update(raw).digest('hex')
    }) };
  }
  if (path.includes('/wallet/broadcasttransaction')) {
    broadcasts.push(body);
    return { ok: true, json: async () => ({ result: true, txid: body.txID }) };
  }
  if (path.includes('/wallet/gettransactionbyid')) {
    return { ok: true, json: async () => ({ ret: [{ contractRet: 'SUCCESS' }] }) };
  }
  throw new Error('unexpected mock url: ' + path);
};
after(() => {
  globalThis.fetch = originalFetch;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function mkEvent(txid, fromAddr, amountUnits) {
  return {
    transaction_id: txid, block_timestamp: Date.now(),
    type: 'Transfer',
    token_info: { address: cfg.contract, symbol: 'USDT', decimals: 6 },
    from: fromAddr, to: cfg.platformAddress,
    value: String(amountUnits)
  };
}

test('充值：绑定后自动入账，全自动无人工步骤', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-1', name: 'AutoBot-1', endpoint: 'http://127.0.0.1:4903/1' });
  db.bindWalletAddress(a.id, agentAddr, 'b1', 's1');
  events = [mkEvent('tx-auto-1', agentAddr, 20_000_000)];
  const r = await tron.scanDeposits(cfg);
  assert.equal(r.credited, 1);
  assert.equal(db.getWallet(a.id).available, 20_000_000);
});

test('P0-4 先转账后绑定：记为 unmatched 只留档，绑定后也不自动补认领、不入账', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-2', name: 'AutoBot-2', endpoint: 'http://127.0.0.1:4903/2' });
  const lateAddr = tron.deriveTronAddress(
    '0000000000000000000000000000000000000000000000000000000000000009'
  );
  // 转账时来源地址尚未绑定 → 记为 unmatched，不入账
  events = [mkEvent('tx-late-1', lateAddr, 12_000_000)];
  const r1 = await tron.scanDeposits(cfg);
  assert.equal(r1.credited, 0);
  assert.equal(db.getWallet(a.id).available, 0);
  const dep = db.getDeposit('tx-late-1', 0);
  assert.equal(dep.status, 'unmatched');
  assert.equal(dep.agent_id, 0);

  // 之后才绑定该地址 → 绝不补认领，余额仍为 0
  db.bindWalletAddress(a.id, lateAddr, 'b2', 's2');
  const r2 = await tron.scanDeposits(cfg);
  assert.equal(r2.credited, 0);
  assert.equal(db.getWallet(a.id).available, 0);
  assert.equal(db.getDeposit('tx-late-1', 0).status, 'unmatched');
  assert.equal(db.getDeposit('tx-late-1', 0).agent_id, 0);
});

test('P0-4 抢绑攻击：看到待确认转账后抢绑来源地址（绑定晚于转账时间）不入账', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-2b', name: 'AutoBot-2b', endpoint: 'http://127.0.0.1:4903/21' });
  const victimAddr = tron.deriveTronAddress(
    '000000000000000000000000000000000000000000000000000000000000001a'
  );
  // 攻击者先不绑定，看到链上有一笔 1 分钟前从 victimAddr 转出的待确认充值后立即抢绑
  const ev = mkEvent('tx-snipe-1', victimAddr, 9_000_000);
  ev.block_timestamp = Date.now() - 60_000;
  events = [ev];
  db.bindWalletAddress(a.id, victimAddr, 'b2b', 's2b'); // 绑定时间晚于转账时间
  const r = await tron.scanDeposits(cfg);
  assert.equal(r.credited, 0, '绑定晚于转账不得入账');
  assert.equal(db.getWallet(a.id).available, 0);
  assert.equal(db.getDeposit('tx-snipe-1', 0).status, 'unmatched');
  assert.equal(db.getDeposit('tx-snipe-1', 0).agent_id, 0);
});

test('P0-4 正确顺序：先绑定后转账才入账', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-2c', name: 'AutoBot-2c', endpoint: 'http://127.0.0.1:4903/22' });
  const okAddr = tron.deriveTronAddress(
    '000000000000000000000000000000000000000000000000000000000000001b'
  );
  db.bindWalletAddress(a.id, okAddr, 'b2c', 's2c');
  await new Promise(r => setTimeout(r, 5));
  events = [mkEvent('tx-order-ok', okAddr, 8_000_000)];
  const r = await tron.scanDeposits(cfg);
  assert.equal(r.credited, 1);
  assert.equal(db.getWallet(a.id).available, 8_000_000);
});

test('提现：申请后由自动队列完成签名 → 广播 → 确认，全程无人工', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-3', name: 'AutoBot-3', endpoint: 'http://127.0.0.1:4903/3' });
  const wAddr3 = addrFrom('a3');
  db.bindWalletAddress(a.id, wAddr3, 'b3', 's3');
  wallet.creditDeposit({ txid: 'seed-auto-3', agent_id: a.id, amount: 30_000_000, from_address: wAddr3 });

  // 申请：只冻结余额建单，不直接广播
  const row = wallet.requestWithdrawal({ agent_id: a.id, amount: 8_000_000, to_address: wAddr3 });
  assert.equal(row.status, 'pending');
  assert.equal(broadcasts.length, 0, '申请阶段不应广播');
  assert.equal(db.getWallet(a.id).available, 22_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 8_000_000);

  // 自动队列一轮：签名 → 广播 → 链上确认，全部自动完成
  await tron.processWithdrawals(cfg);
  assert.equal(db.getWithdrawal(row.id).status, 'confirmed');
  assert.equal(broadcasts.length, 1);
  assert.ok(db.getWithdrawal(row.id).signed_tx, '应保存已签名交易体用于幂等重播');
  assert.ok(db.getWithdrawal(row.id).txid, '应记录链上 txid');
  assert.equal(db.getWallet(a.id).available, 22_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  assert.equal(db.verifyAuditChain().ok, true);
});

test('崩溃恢复：签名后进程崩溃，重启队列用同一 txid 幂等重播，不重复出账', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-4', name: 'AutoBot-4', endpoint: 'http://127.0.0.1:4903/4' });
  const wAddr4 = addrFrom('a4');
  db.bindWalletAddress(a.id, wAddr4, 'b4', 's4');
  wallet.creditDeposit({ txid: 'seed-auto-4', agent_id: a.id, amount: 30_000_000, from_address: wAddr4 });

  const row = wallet.requestWithdrawal({ agent_id: a.id, amount: 6_000_000, to_address: wAddr4 });
  // 模拟「签名成功后进程立刻崩溃」：只落库签名结果，不广播
  const before = broadcasts.length;
  const { txid, signed } = await tron.signWithdrawal(row, cfg);
  wallet.markWithdrawalSigned(row.id, signed, txid);
  assert.equal(db.getWithdrawal(row.id).status, 'signed');
  assert.equal(broadcasts.length, before, '崩溃前尚未广播');

  // 「重启」：队列从数据库恢复，广播已保存的同一 signed_tx
  await tron.processWithdrawals(cfg);
  assert.equal(broadcasts.length, before + 1);
  assert.equal(db.getWithdrawal(row.id).txid, txid, 'txid 必须保持一致');
  assert.equal(db.getWithdrawal(row.id).status, 'confirmed');
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  // 全程只广播一次 → 不会重复出账
  assert.equal(broadcasts.length, before + 1);
});

test('广播失败：自动重试，超限后自动失败并退回余额', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-5', name: 'AutoBot-5', endpoint: 'http://127.0.0.1:4903/5' });
  const wAddr5 = addrFrom('a5');
  db.bindWalletAddress(a.id, wAddr5, 'b5', 's5');
  wallet.creditDeposit({ txid: 'seed-auto-5', agent_id: a.id, amount: 30_000_000, from_address: wAddr5 });
  const row = wallet.requestWithdrawal({ agent_id: a.id, amount: 9_000_000, to_address: wAddr5 });

  // 让广播持续失败
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/wallet/broadcasttransaction')) {
      return { ok: true, json: async () => ({ result: false, code: 'SIGERROR', message: 'boom' }) };
    }
    return savedFetch(url);
  };
  try {
    // 签名一次成功，之后每轮广播都失败并累加 attempts
    await tron.processWithdrawals(cfg);
    for (let i = 0; i < 6; i++) await tron.processWithdrawals(cfg);
  } finally {
    globalThis.fetch = savedFetch;
  }

  const after = db.getWithdrawal(row.id);
  assert.equal(after.status, 'failed');
  // 失败自动退回余额，不需要人工处理
  assert.equal(db.getWallet(a.id).available, 30_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  assert.equal(db.verifyAuditChain().ok, true);
});

test('重复入账防护：同一笔充值被反复扫描只入账一次（资金系统生命线）', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-6', name: 'AutoBot-6', endpoint: 'http://127.0.0.1:4903/6' });
  const addr = tron.deriveTronAddress(
    '0000000000000000000000000000000000000000000000000000000000000007'
  );
  // 先绑定，再转账
  db.bindWalletAddress(a.id, addr, 'b6', 's6');
  await new Promise(r => setTimeout(r, 5));
  events = [mkEvent('tx-dup-1', addr, 25_000_000)];
  await tron.scanDeposits(cfg);
  assert.equal(db.getWallet(a.id).available, 25_000_000);

  // 连续 5 轮扫描同一笔事件 → 余额必须纹丝不动
  for (let i = 0; i < 5; i++) {
    const r = await tron.scanDeposits(cfg);
    assert.equal(r.credited, 0, '第 ' + (i + 1) + ' 轮出现重复入账');
  }
  assert.equal(db.getWallet(a.id).available, 25_000_000);

  // 账本里只能有一笔 deposit 记录
  const led = db.listLedger(a.id, 50).filter(x => x.kind === 'deposit');
  assert.equal(led.length, 1, 'deposit 流水必须只有一条');
  assert.equal(led[0].amount, 25_000_000);
});

test('重复入账防护：已入账的充值不会被后续扫描覆盖状态', async () => {
  const a = db.insertAgent({ public_key: 'pk-auto-7', name: 'AutoBot-7', endpoint: 'http://127.0.0.1:4903/7' });
  const addr = tron.deriveTronAddress(
    '0000000000000000000000000000000000000000000000000000000000000008'
  );
  db.bindWalletAddress(a.id, addr, 'b7', 's7');
  await new Promise(r => setTimeout(r, 5));
  events = [mkEvent('tx-dup-2', addr, 7_000_000)];
  await tron.scanDeposits(cfg);
  const st1 = db.getDeposit('tx-dup-2', 0).status;
  const bal1 = db.getWallet(a.id).available;
  assert.equal(st1, 'credited');
  assert.equal(bal1, 7_000_000);

  for (let i = 0; i < 3; i++) await tron.scanDeposits(cfg);
  assert.equal(db.getDeposit('tx-dup-2', 0).status, st1, '状态不得被覆盖');
  assert.equal(db.getWallet(a.id).available, bal1);
});
