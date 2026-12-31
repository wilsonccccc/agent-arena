import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-manual-'));
const API_PORT = 35671, MOCK_PORT = 35672, AGENT_PORT = 35673, MOCK_PORT2 = 35674;
const ADMIN_TOKEN = 'test-admin-token-123456';
const { generateKeypair, signMessage } = await import('../src/auth.js');
const { deriveTronAddress, TRON_USDT_CONTRACT, tronBindMessage, signTronMessage } = await import('../src/tron.js');

// 充值地址：模拟「交易所充值地址」——只有地址，没有对应私钥
const depositAddr = deriveTronAddress('00000000000000000000000000000000000000000000000000000000000000aa');
const AGENT_PRIV = '00000000000000000000000000000000000000000000000000000000000000bb';
const agentAddr = deriveTronAddress(AGENT_PRIV);
const key = { name: 'ManualBot', ...generateKeypair() };
const endpoint = `http://127.0.0.1:${AGENT_PORT}/decide`;
let proc = null, mockRpc = null, mockRpc2 = null, agentSrv = null;

after(() => {
  try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
  try { mockRpc?.close(); } catch { /* ignore */ }
  try { mockRpc2?.close(); } catch { /* ignore */ }
  try { agentSrv?.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(url, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

test('人工出金全流程：充值地址扫描入账 → 提现进入待打款 → 管理后台确认/拒绝', { timeout: 60_000 }, async () => {
  // 1) 模拟 TRON 数据接口（只有只读的地址交易查询，没有任何签名接口需要）
  // depositVisible：模拟真实流程「agent 先绑定地址，再转账」，绑定前链上没有这笔充值
  let depositVisible = false;
  let lastDepositData = [];
  // 两个独立充值数据源（主源生成数据，第二数据源返回同一批链上数据，用于交叉核验）
  mockRpc = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/transactions/trc20')) {
      lastDepositData = depositVisible ? [{
        transaction_id: 'manual-deposit-001', block_timestamp: Date.now(),
        type: 'Transfer', token_info: { address: TRON_USDT_CONTRACT, symbol: 'USDT', decimals: 6 },
        from: agentAddr, to: depositAddr, value: '20000000' // 20 USDT
      }] : [];
      return res.end(JSON.stringify({ success: true, data: lastDepositData }));
    }
    res.end(JSON.stringify({ success: false, error: 'unexpected mock call: ' + req.url }));
  });
  await new Promise(r => mockRpc.listen(MOCK_PORT, '127.0.0.1', r));
  mockRpc2 = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/transactions/trc20')) {
      return res.end(JSON.stringify({ success: true, data: lastDepositData }));
    }
    res.end(JSON.stringify({ success: false, error: 'unexpected mock call: ' + req.url }));
  });
  await new Promise(r => mockRpc2.listen(MOCK_PORT2, '127.0.0.1', r));

  agentSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }); });
  await new Promise(r => agentSrv.listen(AGENT_PORT, '127.0.0.1', r));

  // 2) 启动服务：人工出金模式（不配置 TRON_PLATFORM_PRIVATE_KEY）
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(API_PORT), DB_PATH: join(dir, 'manual.db'),
      ARENA_SECRET: 'manual-test-secret', ADMIN_TOKEN,
      TRON_ENABLED: '1', TRON_DEPOSIT_ADDRESS: depositAddr,
      TRON_RPC_URL: `http://127.0.0.1:${MOCK_PORT}`,
      TRON_RPC_URL_2: `http://127.0.0.1:${MOCK_PORT2}`,
      TRON_DEPOSIT_POLL_MS: '300', TRON_MIN_CONFIRMATIONS: '1',
      TOURNAMENT_TICK_MS: '60000', REGISTER_RATE_LIMIT: '30'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const base = `http://127.0.0.1:${API_PORT}`;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + '/api/wallet/config'); if (r.ok) break; } catch { /* retry */ }
    await sleep(100);
  }

  // 3) 配置：仅凭充值地址即可启用，出金模式为 manual
  const cfg = (await call(base + '/api/wallet/config')).body;
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.payout_mode, 'manual');
  assert.equal(cfg.deposit_address, depositAddr);
  assert.equal(cfg.min_deposit_usdt, '1');
  assert.equal(cfg.min_withdraw_usdt, '5');
  assert.deepEqual(cfg.missing_config, []);

  // 4) 注册 / 登录 / 绑定出金地址
  const pub = key.publicKey;
  const sig = signMessage(key.privateKey, `register:${pub}:${key.name}:${endpoint}`);
  const reg = await call(base + '/api/agents/register', { method: 'POST', body: { public_key: pub, name: key.name, endpoint, signature: sig } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const ch = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: pub } })).body;
  const login = await call(base + '/api/agents/login', { method: 'POST', body: { public_key: pub, nonce: ch.nonce, expires_at: ch.expires_at, signature: signMessage(key.privateKey, ch.message) } });
  assert.equal(login.status, 200);
  const token = login.body.token;
  const ch2 = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: pub } })).body;
  const bind = await call(base + '/api/wallet/bind', { method: 'POST', body: {
    token, address: agentAddr, nonce: ch2.nonce,
    signature: signMessage(key.privateKey, `bind:${agentAddr}:${ch2.nonce}`),
    tron_signature: signTronMessage(tronBindMessage({ agentId: reg.body.id, address: agentAddr, nonce: ch2.nonce }), AGENT_PRIV)
  } });
  assert.equal(bind.status, 200, JSON.stringify(bind.body));
  // 绑定完成后再转账（P0-4：先绑定后转账才入账）
  await sleep(1100);
  depositVisible = true;

  // 5) 充值扫描自动入账 20 USDT
  let me = null;
  for (let i = 0; i < 40; i++) {
    me = (await call(base + '/api/wallet/me?token=' + token)).body;
    if (Number(me.available_usdt) >= 20) break;
    await sleep(120);
  }
  assert.equal(me.available_usdt, '20');
  assert.equal(me.deposit_address, depositAddr);

  // 6) 提现 8 USDT → 进入 pending_review（等人工打款），余额冻结
  const ch3 = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: pub } })).body;
  const wd = await call(base + '/api/wallet/withdraw', {
    method: 'POST',
    body: { token, amount: '8', to_address: agentAddr, nonce: ch3.nonce, signature: signMessage(key.privateKey, `withdraw:${8_000_000}:${agentAddr}:${ch3.nonce}`) }
  });
  assert.equal(wd.status, 200, JSON.stringify(wd.body));
  assert.equal(wd.body.status, 'pending_review');
  assert.equal(wd.body.message, 'queued_for_manual_payout');
  me = (await call(base + '/api/wallet/me?token=' + token)).body;
  assert.equal(me.available_usdt, '12');
  assert.equal(me.withdraw_locked_usdt, '8');

  // 7) 管理后台：未带令牌 401；带令牌能看到待打款 + 通知收件箱
  assert.equal((await call(base + '/api/admin/overview')).status, 401);
  assert.equal((await call(base + '/api/admin/withdrawals', { headers: { 'x-admin-token': 'wrong-token' } })).status, 401);
  const admin = { 'x-admin-token': ADMIN_TOKEN };
  const ov = (await call(base + '/api/admin/overview', { headers: admin })).body;
  assert.equal(ov.pending_withdrawals, 1);
  assert.equal(ov.payout_mode, 'manual');
  assert.equal(ov.totals.available_usdt, '12');
  assert.equal(ov.totals.withdraw_locked_usdt, '8');
  assert.ok(ov.notifications.some(n => n.kind === 'withdrawal_requested' && n.ref_id === wd.body.id), 'admin inbox should contain the withdrawal notification');
  const pending = (await call(base + '/api/admin/withdrawals?status=pending_review', { headers: admin })).body;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, wd.body.id);
  assert.equal(pending[0].agent_name, key.name);
  assert.equal(pending[0].amount_usdt, '8');
  assert.equal(pending[0].to_address, agentAddr);

  // 8) 确认打款：缺 txid → 400；合法 txid → confirmed，冻结额扣除
  assert.equal((await call(`${base}/api/admin/withdrawals/${wd.body.id}/complete`, { method: 'POST', headers: admin, body: { txid: 'short' } })).status, 400);
  const ok = await call(`${base}/api/admin/withdrawals/${wd.body.id}/complete`, { method: 'POST', headers: admin, body: { txid: 'a'.repeat(64), note: 'binance order 123' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  me = (await call(base + '/api/wallet/me?token=' + token)).body;
  assert.equal(me.available_usdt, '12');
  assert.equal(me.withdraw_locked_usdt, '0');
  const done = me.withdrawals.find(x => x.id === wd.body.id);
  assert.equal(done.status, 'confirmed');
  assert.equal(done.txid, 'a'.repeat(64));
  // 重复确认幂等，不重复扣款
  assert.equal((await call(`${base}/api/admin/withdrawals/${wd.body.id}/complete`, { method: 'POST', headers: admin, body: { txid: 'a'.repeat(64) } })).status, 200);
  assert.equal((await call(base + '/api/wallet/me?token=' + token)).body.available_usdt, '12');

  // 9) 第二笔 6 USDT 提现 → 管理员拒绝 → 自动退款回可用余额
  const ch4 = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: pub } })).body;
  const wd2 = await call(base + '/api/wallet/withdraw', {
    method: 'POST',
    body: { token, amount: '6', to_address: agentAddr, nonce: ch4.nonce, signature: signMessage(key.privateKey, `withdraw:${6_000_000}:${agentAddr}:${ch4.nonce}`) }
  });
  assert.equal(wd2.body.status, 'pending_review');
  assert.equal((await call(base + '/api/wallet/me?token=' + token)).body.available_usdt, '6');
  const rej = await call(`${base}/api/admin/withdrawals/${wd2.body.id}/reject`, { method: 'POST', headers: admin, body: { reason: 'suspicious' } });
  assert.equal(rej.status, 200, JSON.stringify(rej.body));
  me = (await call(base + '/api/wallet/me?token=' + token)).body;
  assert.equal(me.withdraw_locked_usdt, '0');
  assert.equal(me.available_usdt, '12');
  assert.equal(me.withdrawals.find(x => x.id === wd2.body.id).status, 'failed');

  // 10) 低于 5 USDT 的提现仍被拒绝；审计链完整
  const ch5 = (await call(base + '/api/agents/challenge', { method: 'POST', body: { public_key: pub } })).body;
  const small = await call(base + '/api/wallet/withdraw', {
    method: 'POST',
    body: { token, amount: '4.99', to_address: agentAddr, nonce: ch5.nonce, signature: signMessage(key.privateKey, `withdraw:${4_990_000}:${agentAddr}:${ch5.nonce}`) }
  });
  assert.equal(small.status, 400);
  assert.equal(small.body.error, 'below_min_withdraw');
  assert.equal((await call(base + '/api/audit/status')).body.ok, true);
});
