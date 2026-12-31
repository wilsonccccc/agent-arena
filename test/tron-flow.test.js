import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'arena-tronflow-'));
process.env.DB_PATH = join(dir, 'flow.db');
delete process.env.ADMIN_WEBHOOK_URL; // 本用例 mock 了全局 fetch，不触发 webhook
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
const agentFrom = tron.deriveTronAddress(PRIV2);
let lastBroadcast = null;
let mockTs = Date.now();
const originalFetch = globalThis.fetch;


globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (path.includes('/transactions/trc20')) {
    return { ok: true, json: async () => ({
      success: true, data: [{
        transaction_id: 'deposit-tx-001', block_timestamp: mockTs,
        type: 'Transfer', token_info: { address: cfg.contract, symbol: 'USDT', decimals: 6 },
        from: agentFrom, to: cfg.platformAddress, value: '10000000'
      }, {
        // 低于最低充值额 1 USDT：不应入账
        transaction_id: 'deposit-tx-dust', block_timestamp: mockTs,
        type: 'Transfer', token_info: { address: cfg.contract, symbol: 'USDT', decimals: 6 },
        from: agentFrom, to: cfg.platformAddress, value: '500000'
      }, {
        // 转出记录（from 是充值地址）：应被忽略
        transaction_id: 'withdraw-out-001', block_timestamp: mockTs,
        type: 'Transfer', token_info: { address: cfg.contract, symbol: 'USDT', decimals: 6 },
        from: cfg.platformAddress, to: agentFrom, value: '10000000'
      }]
    }) };
  }
  if (path.includes('/wallet/triggercontract')) {
    const raw = createHash('sha256').update(body.parameter).digest('hex');
    return { ok: true, json: async () => ({ raw_data_hex: raw, txID: createHash('sha256').update(raw).digest('hex') }) };
  }
  if (path.includes('/wallet/broadcasttransaction')) {
    lastBroadcast = body;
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

test('TRC20 充值扫描按绑定地址归属、入账幂等；提现签名广播并确认', async () => {
  const a = db.insertAgent({ public_key: 'pk-tron-flow', name: 'TronFlowBot', endpoint: 'http://127.0.0.1:4901/1' });
  db.bindWalletAddress(a.id, agentFrom, 'bind-1', 'sig-1');
  mockTs = Date.now();

  // 1) 扫描充值：10 USDT 入账，0.5 USDT 低于最低额不入账，重复扫描不重复入账
  const r1 = await tron.scanDeposits(cfg);
  assert.equal(r1.scanned, 2);
  assert.equal(r1.credited, 1);
  assert.equal(db.getWallet(a.id).available, 10_000_000);
  assert.equal(db.getDeposit('deposit-tx-dust', 0).status, 'below_min');
  // 入账成功写入管理通知（deposit_credited），且只通知一次
  const creditedNotes = () => db.listAdminNotifications(50).filter(n => n.kind === 'deposit_credited' && n.ref_id === 'deposit-tx-001');
  assert.equal(creditedNotes().length, 1);
  assert.ok(creditedNotes()[0].title.includes('充值已入账 10 USDT') && creditedNotes()[0].title.includes('TronFlowBot'));
  const r2 = await tron.scanDeposits(cfg);
  assert.equal(r2.credited, 0);
  assert.equal(db.getWallet(a.id).available, 10_000_000);
  assert.equal(creditedNotes().length, 1, '重复扫描不得重复通知入账');

  // 2) 申请提现 6 USDT：只冻结余额建单，不立即广播
  const wd = wallet.requestWithdrawal({ agent_id: a.id, amount: 6_000_000, to_address: agentFrom });
  assert.equal(db.getWallet(a.id).available, 4_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 6_000_000);
  assert.equal(wd.status, 'pending');
  assert.equal(lastBroadcast, null, '申请阶段不应广播');

  // 3) 自动队列执行：本地签名 → 广播 → 链上确认，全程无人工
  await tron.processWithdrawals(cfg);
  assert.ok(lastBroadcast.signature.length, 1);
  assert.equal(lastBroadcast.signature[0].length, 130);
  assert.equal(db.getWithdrawal(wd.id).status, 'confirmed');
  assert.ok(db.getWithdrawal(wd.id).txid);
  assert.equal(db.getWallet(a.id).available, 4_000_000);
  assert.equal(db.getWallet(a.id).withdraw_locked, 0);
  assert.equal(db.verifyAuditChain().ok, true);
});

test('充值地址非法时拒绝扫描（充值扫描无需私钥，交易所充值地址也可用）', async () => {
  await assert.rejects(
    () => tron.scanDeposits({ ...cfg, depositAddress: 'TNotAValidAddress', configured: true }),
    /invalid TRON_DEPOSIT_ADDRESS/);
  // 仅凭地址、没有私钥也能扫描充值
  const r = await tron.scanDeposits({ ...cfg, platformPrivateKey: '', autoPayout: false });
  assert.equal(r.credited, 0); // 同一批 txid 已入账，幂等
});
