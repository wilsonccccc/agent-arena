import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-risk-'));
process.env.DB_PATH = join(dir, 'risk.db');

const db = await import('../src/db.js');
const w = await import('../src/wallet.js');
const risk = await import('../src/risk.js');

after(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function mkAgent(i) {
  return db.insertAgent({
    public_key: `pk-risk-${i}`, name: `RiskBot-${i}`, endpoint: `http://127.0.0.1:4902/${i}`
  });
}

test('硬性上限：余额不足与单日超限直接拒绝', () => {
  const a = mkAgent(1);
  w.creditDeposit({ txid: 'r1-' + a.id, agent_id: a.id, amount: 3_000_000, from_address: 'TAAA' });
  assert.deepEqual(risk.hardLimits({ agent_id: a.id, amount: 5_000_000 }),
    { ok: false, code: 'insufficient_balance' });
  assert.equal(risk.hardLimits({ agent_id: a.id, amount: 2_000_000 }).ok, true);

  // 单日上限：累计已申请 1000 USDT 后再申请即超限
  const b = mkAgent(2);
  w.creditDeposit({ txid: 'r2-' + b.id, agent_id: b.id, amount: 2_000_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(b.id, 'TDailyAddr', 'n', 's');
  w.requestWithdrawal({ agent_id: b.id, amount: 999_000_000, to_address: 'TDailyAddr' });
  const over = risk.hardLimits({ agent_id: b.id, amount: 5_000_000 });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'daily_limit_exceeded');
});

test('软性规则：大额 / 新地址 / 首次提现命中并返回冷却时间', () => {
  const a = mkAgent(3);
  w.creditDeposit({ txid: 'r3-' + a.id, agent_id: a.id, amount: 500_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(a.id, 'TRuleAddr', 'n', 's'); // 刚绑定 → new_address 命中

  const ev = risk.evaluate({ agent_id: a.id, amount: 300_000_000, to_address: 'TRuleAddr' });
  assert.ok(ev.flags.includes('large_amount'));
  assert.ok(ev.flags.includes('new_address'));
  assert.ok(ev.flags.includes('first_withdrawal'));
  assert.ok(ev.cooldown > 0);
  assert.ok(ev.eligible_at > Date.now());

  // 小额但仍是首次提现 → 轻度冷却
  const b = mkAgent(4);
  w.creditDeposit({ txid: 'r4-' + b.id, agent_id: b.id, amount: 10_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(b.id, 'TRuleAddr2', 'n', 's');
  const ev2 = risk.evaluate({ agent_id: b.id, amount: 2_000_000, to_address: 'TRuleAddr2' });
  assert.ok(ev2.cooldown > 0, 'first withdrawal should be cooled');
  assert.ok(!ev2.flags.includes('large_amount'));
});

test('频率规则：短时间内多次提现触发 velocity 冷却', () => {
  const a = mkAgent(5);
  w.creditDeposit({ txid: 'r5-' + a.id, agent_id: a.id, amount: 100_000_000, from_address: 'TAAA' });
  db.bindWalletAddress(a.id, 'TVelAddr', 'n', 's');
  // 先做一笔历史提现，使窗口内计数达到阈值
  for (let i = 0; i < risk.RULES.velocityCount; i++) {
    w.requestWithdrawal({ agent_id: a.id, amount: 5_000_000, to_address: 'TVelAddr' });
  }
  const ev = risk.evaluate({ agent_id: a.id, amount: 5_000_000, to_address: 'TVelAddr' });
  assert.ok(ev.flags.includes('velocity'));
  assert.ok(ev.cooldown >= risk.RULES.velocityCooldownMs);
});

test('风控参数可由环境变量覆盖（部署时可调）', () => {
  // RULES 在模块加载时读取环境变量，这里验证默认值结构完整且为正
  for (const [k, v] of Object.entries(risk.RULES)) {
    assert.equal(typeof v, 'number', k + ' should be numeric');
    assert.ok(v > 0, k + ' should be positive');
  }
});
